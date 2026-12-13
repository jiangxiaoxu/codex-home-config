## 子代理调度

- 仅 `/root` 可派发 `principal`. 仅 `/root` 和 `principal` 可创建子代理或转派任务.
- 派发 `principal` 时, 可根据其角色描述调整 `reasoning_effort`.
- 指定 `agent_type` 时, `task_name` 必须以 `<agent_type>_` 开头并后接简洁语义.
