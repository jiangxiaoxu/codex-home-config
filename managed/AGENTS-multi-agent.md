## 子代理调度

- 仅 `/root` 可派发 `principal`. 仅 `/root` 和 `principal` 可创建子代理或转派任务.
- 派发子代理时, 可根据任务需要自主指定模型和推理强度.
- 指定 `agent_type` 时, `task_name` 必须以 `<agent_type>_` 开头并后接简洁语义.
