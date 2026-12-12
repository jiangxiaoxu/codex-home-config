'use strict'

const { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, statSync, unlinkSync } = require('node:fs')
const { createHash, randomUUID } = require('node:crypto')
const { basename, dirname, relative, resolve } = require('node:path')
const process = require('node:process')
const TOML = require('@iarna/toml')
const { parseTOML } = require('toml-eslint-parser')

const minimumNodeMajorVersion = 18
const multiAgentPath = ['features', 'multi_agent_v2']
const tokenBudgetPath = ['features', 'token_budget']
const featureFragments = [
  { name: 'multi-agent', fileName: 'config-multi-agent.toml', path: multiAgentPath },
  { name: 'thread-memory', fileName: 'config-thread-memory.toml', path: tokenBudgetPath }
]
const preferredTopLevelKeyOrder = [
  'model',
  'model_reasoning_effort'
]
const configTomlPolicy = {
  retiredPluginId: 'context-window-rollover-reminder@jxx-codex-plugins',
  syncExcludedInstallPreservedNestedPaths: [
    ['features', 'workspace_dependencies'],
    ['features', 'apps'],
    ['tui', 'model_availability_nux']
  ],
  sync: {
    topLevelAllowlistSource: 'managed/config.toml',
    excludedTopLevelKeys: [
      'projects',
      'model',
      'model_context_window',
      'model_auto_compact_token_limit',
      'model_reasoning_effort',
      'model_catalog_json',
      'service_tier',
      'plan_mode_reasoning_effort',
      'apps'
    ],
    excludedNestedPaths: [
      ['notice', 'model_migrations'],
      ['sandbox_workspace_write', 'writable_roots'],
      ['tui', 'model_availability_nux']
    ],
    childAllowlistedTables: [
      'mcp_servers',
      'marketplaces',
      'plugins'
    ],
    fieldAllowlistedTables: [
      'hooks'
    ]
  },
  install: {
    defaultTopLevelMerge: {
      sourceDefinedAction: 'replace',
      targetOnlyAction: 'preserve'
    },
    preservedTopLevelKeys: [
      'model_context_window',
      'service_tier',
      'plan_mode_reasoning_effort'
    ],
    preservedTopLevelTables: [
      'projects'
    ],
    preservedNestedPaths: [
      ['sandbox_workspace_write', 'writable_roots']
    ],
    removedTopLevelKeys: [
      'model_auto_compact_token_limit'
    ],
    removedTargetOnlyTopLevelKeys: [
      'agents'
    ],
    removedNestedPaths: [
      ['notice', 'model_migrations']
    ],
    namedChildMergedTables: [
      'mcp_servers',
      'marketplaces',
      'plugins'
    ],
    fieldMergedTables: [
      'hooks'
    ]
  }
}

configTomlPolicy.sync.excludedNestedPaths.push(...configTomlPolicy.syncExcludedInstallPreservedNestedPaths)
configTomlPolicy.install.preservedNestedPaths.push(...configTomlPolicy.syncExcludedInstallPreservedNestedPaths)

const installPreservedTopLevelKeys = new Set(configTomlPolicy.install.preservedTopLevelKeys)
const installPreservedTopLevelTables = new Set(configTomlPolicy.install.preservedTopLevelTables)
const partiallyManagedTopLevelTables = new Set(configTomlPolicy.install.namedChildMergedTables)
const syncAllowlistedChildTables = new Set(configTomlPolicy.sync.childAllowlistedTables)
const fieldManagedTopLevelTables = new Set(configTomlPolicy.install.fieldMergedTables)
const syncFieldAllowlistedTables = new Set(configTomlPolicy.sync.fieldAllowlistedTables)
const syncExcludedTopLevelKeys = new Set(configTomlPolicy.sync.excludedTopLevelKeys)
const installRemovedTopLevelKeys = new Set(configTomlPolicy.install.removedTopLevelKeys)
const installRemovedTargetOnlyTopLevelKeys = new Set(configTomlPolicy.install.removedTargetOnlyTopLevelKeys)
const installRemovedNestedPaths = configTomlPolicy.install.removedNestedPaths
const syncExcludedInstallPreservedNestedPaths = configTomlPolicy.syncExcludedInstallPreservedNestedPaths
const installPreservedNestedPaths = configTomlPolicy.install.preservedNestedPaths
const syncExcludedNestedPaths = configTomlPolicy.sync.excludedNestedPaths

function hasOwn (object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

// TOML keys such as __proto__ must remain own data properties.
function setTomlProperty (object, key, value) {
  Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true })
}

function ensureSupportedNodeVersion () {
  const majorVersion = Number.parseInt(process.versions.node.split('.')[0], 10)
  if (Number.isNaN(majorVersion) || majorVersion < minimumNodeMajorVersion) {
    throw new Error(`Node.js ${minimumNodeMajorVersion}+ is required. Found ${process.version}.`)
  }
}

function parseArguments (argv) {
  if (argv.length === 0) {
    throw new Error('Missing command. Expected merge-install or publish-sync.')
  }

  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument: ${token}`)
    }

    const key = token.slice(2)
    const value = rest[index + 1]
    if (typeof value === 'undefined' || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`)
    }

    options[key] = value
    index += 1
  }

  return { command, options }
}

function readTomlSnapshot (filePath, { allowMissing = false } = {}) {
  const resolvedPath = resolve(filePath)
  if (!existsSync(resolvedPath)) {
    if (allowMissing) {
      return {
        ast: null,
        config: {},
        exists: false,
        fingerprint: null,
        resolvedPath,
        text: null
      }
    }

    throw new Error(`TOML file was not found: ${resolvedPath}`)
  }

  const contentBytes = readFileSync(resolvedPath)
  const content = contentBytes.toString('utf8')
  try {
    return {
      ast: parseTOML(content),
      config: normalizeDeveloperInstructionNewlines(TOML.parse(content)),
      exists: true,
      fingerprint: getTomlContentFingerprint(contentBytes),
      resolvedPath,
      text: content
    }
  } catch (error) {
    throw new Error(`Failed to parse TOML from ${resolvedPath}: ${error.message}`)
  }
}

function normalizeDeveloperInstructionNewlines (value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      normalizeDeveloperInstructionNewlines(item)
    }

    return value
  }

  if (!isTomlObject(value)) {
    return value
  }

  for (const key of Object.keys(value)) {
    if (key === 'developer_instructions' && typeof value[key] === 'string') {
      value[key] = value[key].replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      continue
    }

    normalizeDeveloperInstructionNewlines(value[key])
  }

  return value
}

function renderValidatedTomlContent (filePath, value, standalonePaths = []) {
  const generatedContent = TOML.stringify(orderTopLevelKeys(value))
  const content = standalonePaths.reduce(ensureStandaloneTable, generatedContent)
  const generatedConfig = parseGeneratedTomlContent(filePath, content, standalonePaths)
  if (!tomlValuesEqual(generatedConfig, value)) {
    throw new Error(`Refusing to write generated TOML with unexpected semantics to ${resolve(filePath)}.`)
  }

  return { content, generatedConfig }
}

function writeMergeInstallTomlFile ({ outputPath, sourceConfig, mergedConfig, targetSnapshot, legacyPaths, standalonePaths }) {
  const { config: targetConfig, text: targetText } = targetSnapshot
  const content = buildMergeInstallTomlContent({
    sourceConfig,
    mergedConfig,
    targetConfig,
    targetText,
    legacyPaths,
    standalonePaths
  })

  const generatedConfig = parseGeneratedTomlContent(outputPath, content, standalonePaths)
  if (!tomlValuesEqual(generatedConfig, mergedConfig)) {
    throw new Error(`Refusing to write generated TOML with unexpected semantics to ${resolve(outputPath)}.`)
  }

  const expectedSnapshot = relative(outputPath, targetSnapshot.resolvedPath) === '' ? targetSnapshot : null
  writeValidatedTomlContent(outputPath, content, { expectedSnapshot, generatedConfig })
}

function parseGeneratedTomlContent (filePath, content, standalonePaths = []) {
  const resolvedPath = resolve(filePath)
  try {
    const ast = parseTOML(content)
    for (const path of standalonePaths) {
      if (!hasStandaloneTable(ast, path)) throw new Error(`${path.join('.')} must be defined as a standalone table.`)
    }
    return normalizeDeveloperInstructionNewlines(TOML.parse(content))
  } catch (error) {
    throw new Error(`Refusing to write invalid generated TOML to ${resolvedPath}: ${error.message}`)
  }
}

function writeValidatedTomlContent (filePath, content, { expectedSnapshot = null, generatedConfig = null } = {}) {
  const resolvedPath = resolve(filePath)
  if (generatedConfig === null) {
    parseGeneratedTomlContent(resolvedPath, content)
  }

  mkdirSync(dirname(resolvedPath), { recursive: true })
  const temporaryPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporaryPath, content, 'utf8')
    if (expectedSnapshot !== null) {
      assertTomlSnapshotUnchanged(resolvedPath, expectedSnapshot)
    }
    renameSync(temporaryPath, resolvedPath)
  } finally {
    if (existsSync(temporaryPath)) {
      unlinkSync(temporaryPath)
    }
  }
}

function getTomlContentFingerprint (contentBytes) {
  return createHash('sha256').update(contentBytes).digest('hex')
}

function assertTomlSnapshotUnchanged (filePath, expectedSnapshot) {
  const resolvedPath = resolve(filePath)
  const currentSnapshot = readTomlSnapshot(resolvedPath, { allowMissing: true })
  if (currentSnapshot.exists !== expectedSnapshot.exists || currentSnapshot.fingerprint !== expectedSnapshot.fingerprint) {
    throw new Error(`Refusing to replace ${resolvedPath} because it changed while TOML output was being generated.`)
  }
}

function buildMergeInstallTomlContent ({ sourceConfig, mergedConfig, targetConfig = {}, targetText, legacyPaths = [], standalonePaths = [] }) {
  const preservedTargetSections = targetText === null || targetText.length === 0
    ? { dottedTableOwners: new Map(), nestedKeyValueContent: new Map(), preferredRoot: '', preservedNodePaths: new Set(), root: '', tables: '' }
    : collectPreservedTargetTomlSections(targetText, targetConfig, mergedConfig, { legacyPaths, standalonePaths })
  const sourceContribution = buildMergeInstallSourceContribution(sourceConfig, mergedConfig, targetConfig, preservedTargetSections.preservedNodePaths, { legacyPaths })
  const generatedContent = relocateDottedTableContent(
    TOML.stringify(orderTopLevelKeys(sourceContribution)),
    preservedTargetSections.dottedTableOwners,
    preservedTargetSections.nestedKeyValueContent
  )
  let content = insertPreservedNestedKeyValueContent(
    generatedContent,
    preservedTargetSections.nestedKeyValueContent
  )

  if (preservedTargetSections.preferredRoot.length > 0 || preservedTargetSections.root.length > 0 || preservedTargetSections.tables.length > 0) {
    const managedSections = splitTomlRootAndTableContent(content)
    const preservedRootContent = `${preservedTargetSections.preferredRoot}${preservedTargetSections.root}`
    const rootContent = preservedRootContent.length === 0
      ? managedSections.root
      : [preservedTargetSections.preferredRoot, removeTrailingBlankLines(managedSections.root), preservedTargetSections.root].filter(Boolean).map((part) => part.endsWith('\n') ? part : `${part}\n`).join('')
    const tableContent = joinTomlFragments(managedSections.tables, preservedTargetSections.tables)
    content = joinTomlFragments(rootContent, tableContent)
  }

  return standalonePaths.reduce(ensureStandaloneTable, content)
}

function joinTomlFragments (leftContent, rightContent) {
  if (leftContent.length === 0) {
    return rightContent
  }

  if (rightContent.length === 0) {
    return leftContent
  }

  const normalizedLeft = leftContent.replace(/(\r?\n)(?:\r?\n)*$/, '$1')
  const normalizedRight = rightContent.replace(/^(?:\r?\n)+/, '')
  return `${normalizedLeft}\n${normalizedRight}`
}

function buildMergeInstallSourceContribution (sourceConfig, mergedConfig, targetConfig = {}, preservedNodePaths = new Set(), { legacyPaths = [] } = {}) {
  const contribution = {}

  for (const [key, mergedValue] of Object.entries(mergedConfig)) {
    if (canPreserveTomlValue(targetConfig, mergedConfig, key) && !legacyPaths.some((path) => key === path[0])) {
      continue
    }

    if (installPreservedTopLevelTables.has(key) || installRemovedTopLevelKeys.has(key) || installPreservedTopLevelKeys.has(key)) {
      continue
    }

    const value = hasOwn(sourceConfig, key) && fieldManagedTopLevelTables.has(key)
      ? orderTomlKeysLike(mergedValue, sourceConfig[key])
      : mergedValue
    setTomlProperty(contribution, key, cloneTomlValue(value))
  }

  removePreservedTargetPaths(contribution, preservedNodePaths)
  return contribution
}

function cloneTomlValue (value) {
  if (Array.isArray(value)) {
    return value.map((item) => cloneTomlValue(item))
  }

  if (!isTomlObject(value) || value instanceof Date) {
    return value
  }

  const clone = {}
  for (const key of Object.keys(value)) {
    setTomlProperty(clone, key, cloneTomlValue(value[key]))
  }

  return clone
}

function removePreservedTargetPaths (contribution, preservedNodePaths) {
  for (const pathKey of preservedNodePaths) {
    let path = JSON.parse(pathKey)
    const arrayIndex = path.findIndex((segment) => typeof segment === 'number')
    if (arrayIndex !== -1) path = path.slice(0, arrayIndex)
    if (path.length === 1) delete contribution[path[0]]
    else removeNestedPath(contribution, path)
  }
}

function getTomlPathKey (pathSegments) {
  return JSON.stringify(pathSegments)
}

function canPreserveTomlValue (targetConfig, mergedConfig, pathSegment) {
  return hasOwn(targetConfig, pathSegment) && hasOwn(mergedConfig, pathSegment) && tomlValuesEqual(targetConfig[pathSegment], mergedConfig[pathSegment])
}

function collectPreservedTargetTomlContent (targetText, _sourceConfig, targetConfig = {}, mergedConfig = targetConfig) {
  const sections = collectPreservedTargetTomlSections(targetText, targetConfig, mergedConfig)
  return `${sections.preferredRoot}${sections.root}${sections.tables}`
}

function collectPreservedTargetTomlSections (targetText, targetConfig, mergedConfig, { legacyPaths = [], standalonePaths = [] } = {}) {
  let targetAst
  try {
    targetAst = parseTOML(targetText)
  } catch (error) {
    throw new Error(`Failed to parse target TOML syntax for syntax-preserving merge: ${error.message}`)
  }

  function preserveOriginalPath (path) {
    if (legacyPaths.some((legacy) => isTomlPathPrefix(legacy, path) || isTomlPathPrefix(path, legacy))) {
      return false
    }
    return shouldPreserveTargetTomlPath(path, targetConfig, mergedConfig)
  }

  function canRenderInlineAssignment (path, mergedValue) {
    // A standalone table cannot be added below a sealed inline table.
    if (legacyPaths.some((legacy) => isTomlPathPrefix(legacy, path)) || standalonePaths.some((table) => isTomlPathPrefix(path, table))) {
      return false
    }
    return isTomlObject(mergedValue) && !(mergedValue instanceof Date)
  }

  const nodes = targetAst.body[0].body
  const preservedNodes = nodes.map((node) => preserveOriginalPath(getTomlNodePath(node)))
  const nestedKeyValueContent = new Map()
  const preservedNodePaths = new Set()
  const dottedTableOwners = new Map()
  function preserveAssignment (path, tablePath = []) {
    preservedNodePaths.add(getTomlPathKey(path))
    // A dotted assignment defines its intermediate tables. They cannot be
    // defined by another table header in the generated contribution.
    for (let length = tablePath.length + 1; length < path.length; length += 1) {
      dottedTableOwners.set(getTomlPathKey(path.slice(0, length)), tablePath)
    }
  }

  let rootContent = ''
  let preferredRootContent = ''
  let tableContent = ''
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (!preservedNodes[index] && node.type === 'TOMLKeyValue' && node.value.type === 'TOMLInlineTable') {
      const path = getTomlNodePath(node)
      const mergedValue = getTomlPathValue(mergedConfig, path)
      if (canRenderInlineAssignment(path, mergedValue)) {
        preserveAssignment(path)
        rootContent += `${getTomlNodeLeadingComment(targetText, nodes[index - 1], node)}${renderMergedInlineAssignment(targetText, node, getTomlPathValue(targetConfig, path), mergedValue)}`
        continue
      }
    }
    if (preservedNodes[index] && node.type === 'TOMLTable') {
      preservedNodePaths.add(getTomlPathKey(getTomlNodePath(node)))
    }

    if (node.type === 'TOMLKeyValue' && preservedNodes[index]) {
      preserveAssignment(getTomlNodePath(node))
    }

    if (node.type === 'TOMLTable' && !preservedNodes[index]) {
      const tablePath = getTomlNodePath(node)
      if (tablePath.some((segment) => typeof segment === 'number')) {
        continue
      }
      for (let childIndex = 0; childIndex < node.body.length; childIndex += 1) {
        const childNode = node.body[childIndex]
        const childPath = [...tablePath, ...getTomlNodePath(childNode)]
        const keepOriginal = preserveOriginalPath(childPath)
        const mergedValue = getTomlPathValue(mergedConfig, childPath)
        if (!keepOriginal && (childNode.value.type !== 'TOMLInlineTable' || !canRenderInlineAssignment(childPath, mergedValue))) {
          continue
        }

        preserveAssignment(childPath, tablePath)
        const assignment = keepOriginal
          ? targetText.slice(childNode.range[0], findTomlLineEnd(targetText, childNode.range[1]))
          : renderMergedInlineAssignment(targetText, childNode, getTomlPathValue(targetConfig, childPath), mergedValue)
        const childContent = `${getTomlNodeLeadingComment(targetText, node.body[childIndex - 1], childNode, findTomlLineEnd(targetText, node.range[1]))}${assignment}`
        const tablePathKey = getTomlPathKey(tablePath)
        const existingEntry = nestedKeyValueContent.get(tablePathKey)
        nestedKeyValueContent.set(tablePathKey, {
          content: `${existingEntry?.content ?? ''}${childContent}`,
          headerContent: existingEntry?.headerContent ?? targetText.slice(node.range[0], findTomlLineEnd(targetText, node.key.range[1])),
          pathSegments: existingEntry?.pathSegments ?? tablePath
        })
      }
    }

    if (!preservedNodes[index] || node.type !== 'TOMLKeyValue') {
      continue
    }

    const nodeContent = `${getTomlNodeLeadingComment(targetText, nodes[index - 1], node)}${targetText.slice(node.range[0], findTomlLineEnd(targetText, node.range[1]))}`
    if (preferredTopLevelKeyOrder.includes(getTomlNodePath(node)[0])) {
      preferredRootContent += nodeContent
    } else {
      rootContent += nodeContent
    }
  }

  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (!preservedNodes[index] || node.type !== 'TOMLTable' || (nodes[index - 1] && nodes[index - 1].type === 'TOMLTable' && preservedNodes[index - 1])) {
      continue
    }

    let lastPreservedIndex = index
    while (nodes[lastPreservedIndex + 1] && nodes[lastPreservedIndex + 1].type === 'TOMLTable' && preservedNodes[lastPreservedIndex + 1]) {
      lastPreservedIndex += 1
    }

    const previousNode = nodes[index - 1]
    const nextNode = nodes[lastPreservedIndex + 1]
    const start = previousNode ? findTomlLineEnd(targetText, previousNode.range[1]) : 0
    const end = nextNode ? targetText.lastIndexOf('\n', nextNode.range[0] - 1) + 1 : targetText.length
    tableContent += targetText.slice(start, end)
  }

  return { dottedTableOwners, nestedKeyValueContent, preferredRoot: preferredRootContent, preservedNodePaths, root: rootContent, tables: tableContent }
}

function splitTomlRootAndTableContent (content) {
  if (content.length === 0) {
    return { root: '', tables: '' }
  }

  const ast = parseTOML(content)
  const firstTable = ast.body[0].body.find((node) => node.type === 'TOMLTable')
  if (!firstTable) {
    return { root: content, tables: '' }
  }

  const tableStart = findTomlLineStart(content, firstTable.range[0])
  return {
    root: content.slice(0, tableStart),
    tables: content.slice(tableStart)
  }
}

function ensureStandaloneTable (content, featurePath) {
  const ast = parseTOML(content)
  if (hasStandaloneTable(ast, featurePath)) return content

  // The serializer uses an inline value for an empty table and omits parent
  // headers when they contain only child tables. Neither form marks the table
  // as managed, so promote it to an explicit table without rewriting siblings.
  const nodes = ast.body[0].body
  let before
  let after
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    const tablePath = node.type === 'TOMLTable' ? getTomlNodePath(node) : []
    if (node.type === 'TOMLTable' && isTomlPathPrefix(featurePath, tablePath)) {
      const offset = index === 0 ? 0 : findTomlLineEnd(content, nodes[index - 1].range[1])
      before = content.slice(0, offset)
      after = content.slice(offset)
      break
    }

    const assignments = node.type === 'TOMLKeyValue' ? [node] : node.body
    const emptyTableAssignment = assignments.find((assignment) => {
      const path = [...tablePath, ...getTomlNodePath(assignment)]
      return path.length === featurePath.length && isTomlPathPrefix(featurePath, path) && assignment.value.type === 'TOMLInlineTable' && assignment.value.body.length === 0
    })
    if (emptyTableAssignment === undefined) continue

    const owner = node.type === 'TOMLTable' ? node : nodes.filter((candidate) => candidate.type === 'TOMLKeyValue').at(-1)
    const offset = findTomlLineEnd(content, owner.range[1])
    const removeOwner = node.type === 'TOMLTable' && node.body.length === 1
    const assignmentStart = findTomlLineStart(content, removeOwner ? node.range[0] : emptyTableAssignment.range[0])
    before = content.slice(0, assignmentStart) + content.slice(findTomlLineEnd(content, emptyTableAssignment.range[1]), offset)
    after = content.slice(offset)
    break
  }

  if (before === undefined) throw new Error(`Unable to render ${featurePath.join('.')} as a standalone table.`)
  const header = `[${featurePath.join('.')}]\n`
  return joinTomlFragments(before, `${header}${after.length > 0 && !/^\r?\n/.test(after) ? '\n' : ''}${after}`)
}

function relocateDottedTableContent (managedContent, dottedTableOwners, nestedKeyValueContent) {
  if (dottedTableOwners.size === 0) return managedContent

  const nodes = parseTOML(managedContent).body[0].body.filter((node) => node.type === 'TOMLTable')
  if (nodes.length === 0) return managedContent

  let root = managedContent.slice(0, findTomlLineStart(managedContent, nodes[0].range[0]))
  let tables = ''
  const relocatedAssignments = new Map()
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    const owner = dottedTableOwners.get(getTomlPathKey(getTomlNodePath(node)))
    if (owner === undefined) {
      const start = findTomlLineStart(managedContent, node.range[0])
      const end = nodes[index + 1] ? findTomlLineStart(managedContent, nodes[index + 1].range[0]) : managedContent.length
      tables += managedContent.slice(start, end)
      continue
    }

    // Keep the original dotted assignments and emit generated sibling values
    // in the same enclosing table, rather than redefining their shared paths.
    const prefix = node.key.keys.slice(owner.length).map((key) => managedContent.slice(...key.range)).join('.')
    const assignments = node.body.map((child) => `${prefix}.${managedContent.slice(child.range[0], findTomlLineEnd(managedContent, child.range[1]))}`).join('')
    if (owner.length === 0) {
      root = removeTrailingBlankLines(root) + assignments
    } else {
      const ownerKey = getTomlPathKey(owner)
      relocatedAssignments.set(ownerKey, (relocatedAssignments.get(ownerKey) ?? '') + assignments)
    }
  }

  for (const [ownerKey, assignments] of relocatedAssignments) {
    const entry = nestedKeyValueContent.get(ownerKey)
    entry.content = assignments + entry.content
  }
  return joinTomlFragments(root, tables)
}

function renderInlineTomlValue (value) {
  if (Array.isArray(value)) return `[${value.map(renderInlineTomlValue).join(', ')}]`
  if (isTomlObject(value) && !(value instanceof Date)) return `{ ${Object.entries(value).map(([key, child]) => `${JSON.stringify(key)} = ${renderInlineTomlValue(child)}`).join(', ')} }`
  return TOML.stringify({ value }).trim().slice('value = '.length)
}

function renderMergedInlineAssignment (text, node, targetValue, mergedValue) {
  const prefix = text.slice(node.range[0], node.value.range[0])
  const suffix = text.slice(node.value.range[1], findTomlLineEnd(text, node.range[1]))
  return `${prefix}${renderMergedInlineTable(text, node.value, targetValue, mergedValue)}${suffix}`
}

function renderMergedInlineTable (text, node, targetValue, mergedValue) {
  const remaining = cloneTomlValue(mergedValue)
  const entries = []
  for (const child of node.body) {
    const path = getTomlNodePath(child)
    const value = getTomlPathValue(mergedValue, path)
    if (typeof value === 'undefined') continue
    const previousValue = getTomlPathValue(targetValue, path)
    const renderedValue = tomlValuesEqual(previousValue, value)
      ? text.slice(child.value.range[0], child.value.range[1])
      : child.value.type === 'TOMLInlineTable' && isTomlObject(value)
        ? renderMergedInlineTable(text, child.value, previousValue, value)
        : renderInlineTomlValue(value)
    entries.push(`${text.slice(child.range[0], child.value.range[0])}${renderedValue}`)
    removeNestedPath({ root: remaining }, ['root', ...path])
  }
  for (const [key, value] of Object.entries(remaining)) {
    const hasDottedChildren = node.body.some((child) => {
      const path = getTomlNodePath(child)
      return path.length > 1 && path[0] === key
    })
    if (hasDottedChildren) entries.push(...renderDottedInlineEntries(value, [key]))
    else entries.push(`${JSON.stringify(key)} = ${renderInlineTomlValue(value)}`)
  }
  return `{ ${entries.join(', ')} }`
}

function renderDottedInlineEntries (value, path) {
  if (isTomlObject(value) && !(value instanceof Date) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, child]) => renderDottedInlineEntries(child, [...path, key]))
  }
  return [`${path.map((key) => JSON.stringify(key)).join('.')} = ${renderInlineTomlValue(value)}`]
}

function insertPreservedNestedKeyValueContent (managedContent, nestedKeyValueContent) {
  if (nestedKeyValueContent.size === 0) {
    return managedContent
  }

  const managedAst = parseTOML(managedContent)
  const managedTableNodes = managedAst.body[0].body.filter((node) => node.type === 'TOMLTable')
  const insertions = []
  const matchedTablePaths = new Set()
  for (const node of managedTableNodes) {
    const tablePathKey = getTomlPathKey(getTomlNodePath(node))
    const preservedEntry = nestedKeyValueContent.get(tablePathKey)
    if (typeof preservedEntry === 'undefined') {
      continue
    }

    matchedTablePaths.add(tablePathKey)
    insertions.push({ content: preservedEntry.content, offset: findTomlLineEnd(managedContent, node.range[1]) })
  }

  for (const [tablePathKey, preservedEntry] of nestedKeyValueContent) {
    if (matchedTablePaths.has(tablePathKey)) {
      continue
    }

    const firstDescendantTable = managedTableNodes.find((node) => isTomlPathPrefix(preservedEntry.pathSegments, getTomlNodePath(node)) && preservedEntry.pathSegments.length < getTomlNodePath(node).length)
    const offset = firstDescendantTable ? findTomlLineStart(managedContent, firstDescendantTable.range[0]) : managedContent.length
    insertions.push({
      content: `${offset === managedContent.length && managedContent.length > 0 && !managedContent.endsWith('\n') ? '\n' : ''}${preservedEntry.headerContent}${preservedEntry.content}${preservedEntry.content.endsWith('\n\n') ? '' : '\n'}`,
      offset
    })
  }

  let content = managedContent
  // At a shared boundary, apply later fragments first so their final order
  // remains the same and key/value fragments stay ahead of new table headers.
  for (const insertion of insertions.map((entry, index) => ({ ...entry, index })).sort((left, right) => right.offset - left.offset || right.index - left.index)) {
    content = `${content.slice(0, insertion.offset)}${insertion.content}${content.slice(insertion.offset)}`
  }

  return content
}

function isTomlPathPrefix (prefix, candidate) {
  return prefix.length <= candidate.length && prefix.every((segment, index) => segment === candidate[index])
}

function removeTrailingBlankLines (content) {
  return content.replace(/(?:\r?\n){2,}$/, '\n')
}

function findTomlLineEnd (content, offset) {
  const lineBreak = /\r?\n/.exec(content.slice(offset))
  return lineBreak ? offset + lineBreak.index + lineBreak[0].length : content.length
}

function findTomlLineStart (content, offset) {
  return offset === 0 ? 0 : content.lastIndexOf('\n', offset - 1) + 1
}

function getTomlNodeLeadingComment (content, previousNode, node, fallbackStart = 0) {
  const start = previousNode ? findTomlLineEnd(content, previousNode.range[1]) : fallbackStart
  const trivia = content.slice(start, node.range[0])
  return /#[^\r\n]*/.test(trivia) ? trivia : content.slice(findTomlLineStart(content, node.range[0]), node.range[0])
}

function shouldPreserveTargetTomlPath (pathSegments, targetConfig, mergedConfig) {
  if (pathSegments.length === 0) {
    return false
  }

  const arrayIndex = pathSegments.findIndex((segment) => typeof segment === 'number')
  if (arrayIndex !== -1) {
    // Array elements cannot be preserved independently: removing one from the
    // generated contribution would leave a hole or change element order.
    const arrayPath = pathSegments.slice(0, arrayIndex)
    return tomlValuesEqual(getTomlPathValue(targetConfig, arrayPath), getTomlPathValue(mergedConfig, arrayPath))
  }

  if (isRemovedTomlPath(pathSegments)) {
    return false
  }

  const targetValue = getTomlPathValue(targetConfig, pathSegments)
  const mergedValue = getTomlPathValue(mergedConfig, pathSegments)
  return typeof targetValue !== 'undefined' && typeof mergedValue !== 'undefined' && tomlValuesEqual(targetValue, mergedValue)
}

function isRemovedTomlPath (pathSegments) {
  return installRemovedNestedPaths.some((removedPath) => {
    if (pathSegments.length < removedPath.length) {
      return false
    }

    return removedPath.every((segment, index) => pathSegments[index] === segment)
  })
}

function getTomlPathValue (config, pathSegments) {
  let currentValue = config
  for (const segment of pathSegments) {
    if (currentValue === null || typeof currentValue !== 'object' || !hasOwn(currentValue, segment)) {
      return undefined
    }

    currentValue = currentValue[segment]
  }

  return currentValue
}

function tomlValuesEqual (leftValue, rightValue) {
  if (leftValue === rightValue) {
    return true
  }

  if (leftValue instanceof Date || rightValue instanceof Date) {
    return leftValue instanceof Date && rightValue instanceof Date && leftValue.constructor === rightValue.constructor && leftValue.isDate === rightValue.isDate && leftValue.isTime === rightValue.isTime && leftValue.isFloating === rightValue.isFloating && leftValue.toISOString() === rightValue.toISOString()
  }

  if (Number.isNaN(leftValue) && Number.isNaN(rightValue)) return true

  if (Array.isArray(leftValue) || Array.isArray(rightValue)) {
    if (!Array.isArray(leftValue) || !Array.isArray(rightValue) || leftValue.length !== rightValue.length) {
      return false
    }

    return leftValue.every((value, index) => tomlValuesEqual(value, rightValue[index]))
  }

  if (isTomlObject(leftValue) || isTomlObject(rightValue)) {
    if (!isTomlObject(leftValue) || !isTomlObject(rightValue)) {
      return false
    }

    const leftKeys = Object.keys(leftValue).sort()
    const rightKeys = Object.keys(rightValue).sort()
    if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) {
      return false
    }

    return leftKeys.every((key) => tomlValuesEqual(leftValue[key], rightValue[key]))
  }

  return false
}

function getTomlNodePath (node) {
  if (node.type === 'TOMLTable') {
    return node.resolvedKey
  }

  if (node.type === 'TOMLKeyValue') {
    return node.key.keys.map((key) => key.type === 'TOMLQuoted' ? key.value : key.name)
  }

  return []
}

function orderTopLevelKeys (config) {
  const orderedConfig = {}

  for (const key of preferredTopLevelKeyOrder) {
    if (hasOwn(config, key)) {
      setTomlProperty(orderedConfig, key, config[key])
    }
  }

  for (const key of Object.keys(config)) {
    if (hasOwn(orderedConfig, key)) {
      continue
    }

    setTomlProperty(orderedConfig, key, config[key])
  }

  return orderedConfig
}

function isTomlObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mergeNamedChildEntries (preferredValue, fallbackValue) {
  if (!isTomlObject(preferredValue) || !isTomlObject(fallbackValue)) {
    return preferredValue
  }

  const mergedValue = {}
  for (const key of Object.keys(preferredValue)) {
    setTomlProperty(mergedValue, key, preferredValue[key])
  }

  for (const key of Object.keys(fallbackValue)) {
    if (hasOwn(preferredValue, key)) {
      continue
    }

    setTomlProperty(mergedValue, key, fallbackValue[key])
  }

  return mergedValue
}

function pickNamedChildEntriesByAllowlist (candidateValue, allowlistValue) {
  if (!isTomlObject(candidateValue) || !isTomlObject(allowlistValue)) {
    return candidateValue
  }

  const filteredValue = {}
  for (const key of Object.keys(candidateValue)) {
    if (!hasOwn(allowlistValue, key)) {
      continue
    }

    setTomlProperty(filteredValue, key, candidateValue[key])
  }

  return filteredValue
}

function pickManagedFields (candidateValue, managedValue) {
  if (!isTomlObject(candidateValue) || !isTomlObject(managedValue)) {
    return cloneTomlValue(candidateValue)
  }

  const filteredValue = {}
  for (const key of Object.keys(managedValue)) {
    if (hasOwn(candidateValue, key)) {
      setTomlProperty(filteredValue, key, pickManagedFields(candidateValue[key], managedValue[key]))
    }
  }
  return filteredValue
}

function mergeManagedFields (sourceValue, targetValue) {
  if (!isTomlObject(sourceValue) || !isTomlObject(targetValue)) {
    return cloneTomlValue(sourceValue)
  }

  const mergedValue = cloneTomlValue(targetValue)
  for (const key of Object.keys(sourceValue)) {
    setTomlProperty(mergedValue, key, mergeManagedFields(sourceValue[key], targetValue[key]))
  }
  return mergedValue
}

function buildMergeInstallConfig (sourceConfig, targetConfig, { slim = false } = {}) {
  const mergedConfig = {}

  for (const key of Object.keys(sourceConfig)) {
    if (installPreservedTopLevelTables.has(key) || installRemovedTopLevelKeys.has(key) || installPreservedTopLevelKeys.has(key)) {
      continue
    }

    if (fieldManagedTopLevelTables.has(key)) {
      setTomlProperty(mergedConfig, key, mergeManagedFields(sourceConfig[key], targetConfig[key]))
      continue
    }

    if (partiallyManagedTopLevelTables.has(key) && hasOwn(targetConfig, key)) {
      setTomlProperty(mergedConfig, key, mergeNamedChildEntries(sourceConfig[key], targetConfig[key]))
      continue
    }

    setTomlProperty(mergedConfig, key, sourceConfig[key])
  }

  for (const key of Object.keys(targetConfig)) {
    if (installPreservedTopLevelTables.has(key) || installRemovedTopLevelKeys.has(key)) {
      continue
    }

    if (installPreservedTopLevelKeys.has(key)) {
      setTomlProperty(mergedConfig, key, targetConfig[key])
      continue
    }

    if (hasOwn(sourceConfig, key) || installRemovedTargetOnlyTopLevelKeys.has(key)) {
      continue
    }

    setTomlProperty(mergedConfig, key, targetConfig[key])
  }

  for (const tableName of installPreservedTopLevelTables) {
    if (hasOwn(targetConfig, tableName)) {
      setTomlProperty(mergedConfig, tableName, targetConfig[tableName])
    }
  }

  if (slim) delete mergedConfig.model_catalog_json
  else delete mergedConfig.model_context_window

  preserveNestedPaths(mergedConfig, targetConfig, installPreservedNestedPaths)
  removeNestedPaths(mergedConfig, installRemovedNestedPaths)
  for (const { path } of featureFragments) {
    const install = readNestedPath(sourceConfig, path) !== undefined && (path !== tokenBudgetPath || isThreadMemoryEnabled(targetConfig))
    if (!install && readNestedPath(mergedConfig, path) !== undefined) {
      mergedConfig.features = { ...mergedConfig.features }
      removeNestedPath(mergedConfig, path)
    }
  }
  removeRetiredPlugin(mergedConfig)
  return mergedConfig
}

function orderTomlKeysLike (value, previousValue) {
  if (!isTomlObject(value) || value instanceof Date) {
    return value
  }

  const previousTable = isTomlObject(previousValue) && !(previousValue instanceof Date) ? previousValue : {}
  const orderedEntries = []
  const keys = new Set([...Object.keys(previousTable), ...Object.keys(value)])
  for (const key of keys) {
    if (hasOwn(value, key)) {
      orderedEntries.push([key, orderTomlKeysLike(value[key], previousTable[key])])
    }
  }
  return Object.fromEntries(orderedEntries)
}

function buildPublishedSyncConfig (localConfig, managedConfig) {
  const publishedConfig = {}
  const activeManagedConfig = { ...managedConfig }
  removeRetiredPlugin(activeManagedConfig)
  const managedTopLevelKeys = new Set(Object.keys(activeManagedConfig))

  for (const key of Object.keys(localConfig)) {
    if (!managedTopLevelKeys.has(key) || syncExcludedTopLevelKeys.has(key)) {
      continue
    }

    if (syncFieldAllowlistedTables.has(key)) {
      setTomlProperty(publishedConfig, key, pickManagedFields(localConfig[key], activeManagedConfig[key]))
      continue
    }

    if (syncAllowlistedChildTables.has(key)) {
      const managedAllowlist = isTomlObject(activeManagedConfig[key]) ? activeManagedConfig[key] : {}
      const filteredValue = pickNamedChildEntriesByAllowlist(localConfig[key], managedAllowlist)
      if (key === 'mcp_servers' && isTomlObject(filteredValue) && Object.keys(filteredValue).length === 0) {
        continue
      }
      setTomlProperty(publishedConfig, key, filteredValue)
      continue
    }

    setTomlProperty(publishedConfig, key, localConfig[key])
  }

  const orderedConfig = orderTomlKeysLike(publishedConfig, activeManagedConfig)
  for (const pathSegments of [...syncExcludedNestedPaths, multiAgentPath, tokenBudgetPath]) {
    removeNestedPath(orderedConfig, pathSegments, { keepTopLevel: pathSegments[0] === 'features' })
  }
  removeRetiredPlugin(orderedConfig)
  return orderedConfig
}

function removeRetiredPlugin (config) {
  const pluginId = configTomlPolicy.retiredPluginId
  if (isTomlObject(config.plugins) && hasOwn(config.plugins, pluginId)) {
    config.plugins = { ...config.plugins }
    removeNestedPath(config, ['plugins', pluginId])
  }

  const hookState = getTomlPathValue(config, ['hooks', 'state'])
  if (!isTomlObject(hookState)) {
    return
  }

  const retiredHooks = Object.keys(hookState).filter((key) => key.startsWith(`${pluginId}:`))
  if (retiredHooks.length > 0) {
    config.hooks = { ...config.hooks, state: { ...hookState } }
    removeNestedPaths(config, retiredHooks.map((key) => ['hooks', 'state', key]))
  }
}

function removeNestedPaths (config, nestedPaths) {
  for (const pathSegments of nestedPaths) {
    removeNestedPath(config, pathSegments)
  }
}

function preserveNestedPaths (destinationConfig, sourceConfig, nestedPaths) {
  for (const pathSegments of nestedPaths) {
    preserveNestedPath(destinationConfig, sourceConfig, pathSegments)
  }
}

function preserveNestedPath (destinationConfig, sourceConfig, pathSegments) {
  if (pathSegments.length < 2) {
    return
  }

  const sourceValue = readNestedPath(sourceConfig, pathSegments)
  if (typeof sourceValue === 'undefined') {
    removeNestedPath(destinationConfig, pathSegments)
    return
  }

  writeNestedPath(destinationConfig, pathSegments, sourceValue)
}

function removeNestedPath (config, pathSegments, { keepTopLevel = false } = {}) {
  if (pathSegments.length === 0) {
    return
  }

  const [topLevelKey, ...restPath] = pathSegments
  if (!hasOwn(config, topLevelKey) || restPath.length === 0) {
    return
  }

  if (config[topLevelKey] === null || typeof config[topLevelKey] !== 'object') {
    return
  }

  removeNestedPathFromObject(config, config[topLevelKey], topLevelKey, restPath, !keepTopLevel)
}

function removeNestedPathFromObject (parent, currentValue, currentKey, remainingPath, pruneEmpty = true) {
  if (remainingPath.length === 0) {
    return
  }

  const [nextKey, ...restPath] = remainingPath
  if (!hasOwn(currentValue, nextKey)) {
    return
  }

  if (restPath.length === 0) {
    delete currentValue[nextKey]
  } else {
    const nextValue = currentValue[nextKey]
    if (nextValue === null || typeof nextValue !== 'object') {
      return
    }

    removeNestedPathFromObject(currentValue, nextValue, nextKey, restPath)
  }

  if (pruneEmpty && Object.keys(currentValue).length === 0) {
    delete parent[currentKey]
  }
}

function readNestedPath (config, pathSegments) {
  let currentValue = config

  for (const pathSegment of pathSegments) {
    if (!isTomlObject(currentValue) || !hasOwn(currentValue, pathSegment)) {
      return undefined
    }

    currentValue = currentValue[pathSegment]
  }

  return currentValue
}

function writeNestedPath (config, pathSegments, value) {
  let currentValue = config

  for (let index = 0; index < pathSegments.length - 1; index += 1) {
    const pathSegment = pathSegments[index]
    if (!isTomlObject(currentValue[pathSegment])) {
      currentValue[pathSegment] = {}
    }

    currentValue = currentValue[pathSegment]
  }

  currentValue[pathSegments[pathSegments.length - 1]] = value
}

function isThreadMemoryEnabled (config) {
  return readNestedPath(config, ['plugins', 'thread-memory@jxx-codex-plugins', 'enabled']) === true
}

function hasStandaloneTable (ast, path) {
  return ast?.body[0].body.some((node) => node.type === 'TOMLTable' && node.kind === 'standard' &&
    node.resolvedKey.length === path.length && isTomlPathPrefix(path, node.resolvedKey)) ?? false
}

function assertBaseConfigFilePath (filePath) {
  const fragment = featureFragments.find(({ fileName }) => basename(filePath).toLowerCase() === fileName)
  if (fragment) {
    throw new Error(`The file ${resolve(filePath)} is reserved for the ${fragment.name} configuration fragment.`)
  }
}

function readManagedConfigSnapshots (basePath, localSnapshot = null) {
  assertBaseConfigFilePath(basePath)
  const base = readTomlSnapshot(basePath)
  const fragments = []
  for (const { fileName, path } of featureFragments) {
    const fragmentPath = resolve(dirname(base.resolvedPath), fileName)
    const key = path.join('.')
    if (readNestedPath(base.config, path) !== undefined) {
      throw new Error(`${key} must be managed in ${fragmentPath}, not ${base.resolvedPath}.`)
    }

    // A legacy local definition is excluded from publication without touching its fragment.
    if (localSnapshot && readNestedPath(localSnapshot.config, path) !== undefined && !hasStandaloneTable(localSnapshot.ast, path)) {
      if (!statSync(fragmentPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`TOML file was not found: ${fragmentPath}`)
      }
      continue
    }

    const snapshot = readTomlSnapshot(fragmentPath)
    const value = readNestedPath(snapshot.config, path)
    if (value !== undefined && !hasStandaloneTable(snapshot.ast, path)) {
      throw new Error(`${key} must use an explicit [${key}] table in ${snapshot.resolvedPath}.`)
    }
    const otherConfig = cloneTomlValue(snapshot.config)
    removeNestedPath(otherConfig, path)
    if (Object.keys(otherConfig).length !== 0) {
      throw new Error(`Only ${key} may be managed in ${snapshot.resolvedPath}.`)
    }
    fragments.push({ fileName, path, snapshot, value })
  }
  return { base, fragments }
}

function mergeInstallConfig ({ sourcePath, targetPath, outputPath, modelCatalogJson, slim = false }) {
  assertBaseConfigFilePath(outputPath)
  const targetSnapshot = readTomlSnapshot(targetPath, { allowMissing: true })
  const { base, fragments } = readManagedConfigSnapshots(sourcePath)
  const sourceConfig = base.config
  const legacyPaths = []
  const standalonePaths = []
  for (const { path, value } of fragments) {
    if (readNestedPath(targetSnapshot.config, path) !== undefined && !hasStandaloneTable(targetSnapshot.ast, path)) {
      legacyPaths.push(path)
    }
    if (value === undefined || (path === multiAgentPath ? slim : !isThreadMemoryEnabled(targetSnapshot.config))) continue

    if (!hasOwn(sourceConfig, 'features') && isTomlObject(targetSnapshot.config.features)) {
      sourceConfig.features = { ...targetSnapshot.config.features }
      delete sourceConfig.features.multi_agent_v2
      delete sourceConfig.features.token_budget
    }
    if (path === multiAgentPath) {
      sourceConfig.features = { multi_agent_v2: value, ...sourceConfig.features }
    } else {
      writeNestedPath(sourceConfig, path, value)
    }
    standalonePaths.push(path)
  }
  if (typeof modelCatalogJson !== 'undefined') {
    sourceConfig.model_catalog_json = modelCatalogJson
  }
  const mergedConfig = buildMergeInstallConfig(sourceConfig, targetSnapshot.config, { slim })
  writeMergeInstallTomlFile({ outputPath, sourceConfig, mergedConfig, targetSnapshot, legacyPaths, standalonePaths })
}

function publishSyncConfig ({ localPath, managedPath, outputPath }) {
  assertBaseConfigFilePath(outputPath)
  const localSnapshot = readTomlSnapshot(localPath)
  const localConfig = localSnapshot.config
  const { base, fragments } = readManagedConfigSnapshots(managedPath, localSnapshot)
  const publishedConfig = buildPublishedSyncConfig(localConfig, base.config)
  const outputs = [{ path: outputPath, snapshot: base, ...renderValidatedTomlContent(outputPath, publishedConfig) }]
  for (const { fileName, path, snapshot } of fragments) {
    const destination = resolve(dirname(resolve(outputPath)), fileName)
    const value = readNestedPath(localConfig, path)
    if (value !== undefined && (path !== tokenBudgetPath || isThreadMemoryEnabled(localConfig))) {
      const fragment = {}
      writeNestedPath(fragment, path, value)
      const rendered = renderValidatedTomlContent(destination, orderTomlKeysLike(fragment, snapshot.config), [path])
      outputs.push({ path: destination, snapshot, ...rendered })
    } else if (relative(destination, snapshot.resolvedPath) !== '') {
      outputs.push({ path: destination, snapshot, content: snapshot.text, generatedConfig: snapshot.config })
    }
  }

  const written = []
  try {
    for (const { path, snapshot, content, generatedConfig } of outputs) {
      const previous = relative(path, snapshot.resolvedPath) === '' ? snapshot : readTomlSnapshot(path, { allowMissing: true })
      writeValidatedTomlContent(path, content, { expectedSnapshot: previous, generatedConfig })
      written.push({ path, previous, content })
    }
  } catch (writeError) {
    const errors = [writeError.message]
    for (const { path, previous, content } of written.reverse()) {
      const expectedSnapshot = { exists: true, fingerprint: getTomlContentFingerprint(Buffer.from(content, 'utf8')) }
      try {
        if (previous.exists) {
          writeValidatedTomlContent(path, previous.text, { expectedSnapshot, generatedConfig: previous.config })
        } else {
          assertTomlSnapshotUnchanged(path, expectedSnapshot)
          unlinkSync(resolve(path))
        }
      } catch (restoreError) {
        errors.push(`Failed to restore ${resolve(path)}: ${restoreError.message}`)
      }
    }
    if (errors.length > 1) throw new Error(errors.join('\n'))
    throw writeError
  }
}

function runCli () {
  ensureSupportedNodeVersion()
  const { command, options } = parseArguments(process.argv.slice(2))

  switch (command) {
    case 'merge-install':
      if (!options.source || !options.target || !options.output) {
        throw new Error('merge-install requires --source, --target, and --output.')
      }

      mergeInstallConfig({
        sourcePath: options.source,
        targetPath: options.target,
        outputPath: options.output,
        modelCatalogJson: options['model-catalog-json'],
        slim: options.slim === '1'
      })
      break
    case 'publish-sync':
      if (!options.local || !options.managed || !options.output) {
        throw new Error('publish-sync requires --local, --managed, and --output.')
      }

      publishSyncConfig({
        localPath: options.local,
        managedPath: options.managed,
        outputPath: options.output
      })
      break
    default:
      throw new Error(`Unsupported command: ${command}`)
  }
}

module.exports = {
  buildMergeInstallConfig,
  buildMergeInstallTomlContent,
  buildPublishedSyncConfig,
  collectPreservedTargetTomlContent,
  configTomlPolicy,
  ensureSupportedNodeVersion,
  mergeInstallConfig,
  orderTopLevelKeys,
  parseArguments,
  publishSyncConfig,
  readTomlSnapshot,
  writeValidatedTomlContent,
  installRemovedTopLevelKeys,
  installRemovedNestedPaths,
  syncExcludedNestedPaths,
  syncExcludedTopLevelKeys,
  syncAllowlistedChildTables,
  installPreservedTopLevelKeys,
  syncExcludedInstallPreservedNestedPaths
}

if (require.main === module) {
  try {
    runCli()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
