/** Built-in, read-only skills loaded only by the current-turn world verifier. */
export const WORLD_VALIDATION_SKILLS = [
  {
    name: "世界法则与因果",
    instructions: "遵守本世界明确给出的自然、技术、超自然、社会与规则设定；检查行动结果是否有因果依据。不要用现实常识覆盖世界已声明的规则。",
  },
  {
    name: "时空与当前状态",
    instructions: "核对人物存亡、位置、物品、资源、任务、时间与承诺。只有当本轮内容直接违反输入中的权威状态时才报硬冲突。",
  },
  {
    name: "角色知识与连续性",
    instructions: "检查角色是否有途径知道秘密或远处发生的事；不得把玩家未做的选择、未说的意图或未发生的事件写成既定事实。",
  },
  {
    name: "行动与事件后果",
    instructions: "核对叙事、对白和事件提议是否对应本轮玩家行动；事件提议只是候选，不得把未通过规则引擎的提议说成已经落地。",
  },
  {
    name: "自由行动与不确定性",
    instructions: "允许玩家提出世界设定未列出的合理行动与创意解法。未知不等于错误；仅把可由权威状态或规则直接证明的矛盾标为 hard，其余最多标为 uncertain。",
  },
] as const;
