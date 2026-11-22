<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import { isElectronEnvironment } from "@/modules/ai/electron-fetch-proxy";
import { onBeforeRouteLeave } from "vue-router";
import { Plus, Trash2, Key, ShieldAlert, CheckCircle2, XCircle, Eye, EyeOff } from "@lucide/vue";
import { useAiConfigStore, type ConnectionTestResult } from "@/app/stores/ai-config";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { AI_TASK_LABELS, AI_TASKS, AI_TEXT_TASKS, activeGlobalConfigId, resolveAiConfigForWorld, setActiveGlobalConfigId, tokenBudgetConflicts } from "@/modules/ai/ai-config-resolver";
import { DEFAULT_AGENT_LIMITS, MAX_AGENT_DURATION_MS } from "@/modules/ai/agent-limits";
import { listAdapters } from "@/modules/ai/providers/adapter-registry";
import type { AgentLimits, AiConfig, AiTask, AiTextTask } from "@/types";

const store = useAiConfigStore();
const game = useGameStore();
const { showError, showSuccess } = useToast();

const editing = ref<AiConfig | null>(null);
const keyInput = ref("");
const showKey = ref(false);
const storeLocally = ref(false);
const testing = ref(false);
const testResult = ref<ConnectionTestResult | null>(null);
const pendingDelete = ref<AiConfig | null>(null);
const selectedGlobalId = ref<string | null>(null);

const configs = computed(() => store.configs);
/** 已注册的适配器 ID：只能从这些值里选，避免手填出「未注册」配置。 */
const adapterIds = ref<string[]>(listAdapters());
const adapterOptions = computed<Array<{ id: string; label: string }>>(() => {
  const ids = adapterIds.value.length ? adapterIds.value : ["openai-compatible"];
  const current = editing.value?.providerName?.trim();
  const options = ids.map((id) => ({ id, label: id }));
  // 旧配置里的未知 ID 仍然列出（标注未注册），由用户显式改成可用值，不做静默替换。
  return current && !ids.includes(current) ? [{ id: current, label: `（未注册）${current}` }, ...options] : options;
});

function refreshAdapters(): void {
  adapterIds.value = listAdapters();
}

/** 单次输出上限不低于预算的任务：这类配置会在预扣阶段被拒，保存时也会被拦下。 */
const budgetConflicts = computed(() => (editing.value ? tokenBudgetConflicts(editing.value) : []));
const agentLimitFields: Array<{ key: keyof AgentLimits; label: string }> = [
  { key: "maxRequests", label: "每回合模型请求数" },
  { key: "maxStepsPerAgent", label: "每个 Agent 请求数" },
  { key: "maxToolCalls", label: "每回合工具调用数" },
  { key: "maxDurationMs", label: "每回合耗时（毫秒）" },
  { key: "maxTotalTokens", label: "每回合输入及输出 Token 预算" },
];

const isDirty = computed(() => {
  return editing.value !== null || keyInput.value.length > 0;
});

const isDesktop = isElectronEnvironment();

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  if (isDirty.value) {
    event.preventDefault();
    event.returnValue = "";
  }
}

onBeforeRouteLeave((_to, _from, next) => {
  if (isDirty.value) {
    const confirmed = window.confirm("当前有未保存的 AI 配置，确定要离开吗？");
    if (confirmed) {
      next();
    } else {
      next(false);
    }
  } else {
    next();
  }
});

onMounted(async () => {
  window.addEventListener("beforeunload", handleBeforeUnload);
  refreshAdapters();
  await store.loadConfigs();
  await syncActiveConfig();
});

onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", handleBeforeUnload);
});

async function syncActiveConfig(): Promise<void> {
  await resolveAiConfigForWorld();
  selectedGlobalId.value = activeGlobalConfigId();
}

async function selectGlobalConfig(config: AiConfig): Promise<void> {
  if (config.worldId) return;
  setActiveGlobalConfigId(config.id);
  selectedGlobalId.value = config.id;
  await game.refreshAiConfig();
  showSuccess("当前全局 AI 配置已切换");
}

function startNew(): void {
  refreshAdapters();
  editing.value = store.createDraft();
  keyInput.value = "";
  storeLocally.value = false;
  testResult.value = null;
}

function startEdit(config: AiConfig): void {
  refreshAdapters();
  const draft = JSON.parse(JSON.stringify(config)) as AiConfig;
  // 下拉框按去空白后的值匹配，否则带空格的历史值会显示为未选中。
  draft.providerName = draft.providerName?.trim() ?? "";
  editing.value = draft;
  keyInput.value = "";
  storeLocally.value = config.apiKeyStorage === "local";
  testResult.value = null;
}

function cancelEdit(): void {
  editing.value = null;
  keyInput.value = "";
}

function setDefaultReasoningEffort(event: Event): void {
  if (!editing.value) return;
  const value = (event.target as HTMLSelectElement).value;
  if (value === "low" || value === "medium" || value === "high") editing.value.reasoningEffort = value;
  else delete editing.value.reasoningEffort;
}

function setTaskReasoningEffort(task: AiTask, event: Event): void {
  if (!editing.value) return;
  const value = (event.target as HTMLSelectElement).value;
  const next = { ...editing.value.taskReasoningEffort };
  if (value === "provider-default" || value === "low" || value === "medium" || value === "high") next[task] = value;
  else delete next[task];
  editing.value.taskReasoningEffort = next;
}

function setTaskModel(task: AiTask, event: Event): void {
  if (!editing.value) return;
  const value = (event.target as HTMLInputElement).value.trim();
  const next = { ...editing.value.taskModels };
  if (value) next[task] = value.slice(0, 120);
  else delete next[task];
  editing.value.taskModels = next;
}

function setTaskMaxOutputTokens(task: AiTextTask, event: Event): void {
  if (!editing.value) return;
  const input = event.target as HTMLInputElement;
  const next = { ...editing.value.taskMaxOutputTokens };
  if (input.value === "" && !input.validity.badInput) delete next[task];
  else next[task] = input.validity.badInput ? NaN : Number(input.value);
  editing.value.taskMaxOutputTokens = next;
}

function setAgentLimit(key: keyof AgentLimits, event: Event): void {
  if (!editing.value) return;
  const input = event.target as HTMLInputElement;
  const next = { ...editing.value.agentConfig };
  if (input.value === "" && !input.validity.badInput) delete next[key];
  else next[key] = input.validity.badInput ? NaN : Number(input.value);
  editing.value.agentConfig = next;
}

function setDialogueLimit(key: "dialogueMaxSpeakers" | "dialogueMaxCharacters", event: Event): void {
  if (!editing.value) return;
  const input = event.target as HTMLInputElement;
  if (input.value === "" && !input.validity.badInput) delete editing.value[key];
  else editing.value[key] = input.validity.badInput ? NaN : Number(input.value);
}

async function save(): Promise<void> {
  if (!editing.value) return;
  try {
    await store.saveConfig(editing.value, keyInput.value || undefined, storeLocally.value);
    await syncActiveConfig();
    showSuccess("AI 配置已保存");
    editing.value = null;
    keyInput.value = "";
    // 立刻让正在进行的游戏重新解析配置（否则要刷新页面才生效）
    await game.refreshAiConfig();
  } catch (e) {
    showError(`保存失败：${(e as Error).message}`);
  }
}

async function runTest(): Promise<void> {
  if (!editing.value) return;
  testing.value = true;
  testResult.value = null;
  try {
    testResult.value = await store.testConnection(editing.value, keyInput.value || undefined);
  } finally {
    testing.value = false;
  }
}

async function confirmDelete(): Promise<void> {
  const config = pendingDelete.value;
  pendingDelete.value = null;
  if (!config) return;
  try {
    await store.deleteConfig(config.id);
    if (config.id === selectedGlobalId.value) setActiveGlobalConfigId(null);
    await syncActiveConfig();
    showSuccess("配置已删除");
    await game.refreshAiConfig();
  } catch (e) {
    showError((e as Error).message);
  }
}
</script>

<template>
  <div class="ai-settings">
    <header class="page-header">
      <h1>AI 服务与模型配置</h1>
      <p class="hint">兼容 OpenAI 风格 Chat Completions API。可配置多个服务商并随时切换；切换模型不会改变游戏状态、历史记忆与规则。</p>
    </header>

    <section class="panel security-note">
      <h2><ShieldAlert :size="18" /> 密钥安全</h2>
      <ul>
        <li>浏览器内的 API Key <strong>无法对使用者本人保密</strong>，请勿在共享设备上保存。</li>
        <li v-if="isDesktop">密钥默认仅保存在当前会话。勾选本地保存时，客户端使用系统密钥存储加密；无法加密时会提示改用会话保存。</li>
        <li v-else>密钥默认仅保存在当前会话内存中（刷新页面即失效）；只有勾选"本地保存"才会<strong>以明文写入浏览器 IndexedDB</strong>（随 AI 配置文件同库保存，不写 localStorage），"清空所有本地数据"会一并清除。</li>
        <li>密钥不会写入源码、日志或导出的存档文件；供应商错误信息会脱敏。</li>
        <li>部分服务商限制浏览器跨域（CORS）调用，连接测试会明确提示。</li>
      </ul>
    </section>

    <section class="panel config-list">
      <div class="list-header">
        <h2>已保存的配置</h2>
        <button class="btn btn-primary btn-sm" @click="startNew"><Plus :size="14" /> 新建配置</button>
      </div>
      <div v-if="configs.length === 0" class="hint">尚无配置。点击"新建配置"添加第一个服务商。</div>
      <p v-if="configs.length" class="hint">当前全局配置用于没有专属配置的世界；世界专属配置优先。所选配置缺少密钥时，请编辑补充密钥。</p>
      <p v-if="selectedGlobalId && !configs.some(c => c.id === selectedGlobalId && !c.worldId)" class="hint warning-text">当前全局配置已不存在，请选择其他配置。</p>
      <table v-if="configs.length > 0" class="config-table">
        <thead>
          <tr><th>服务商</th><th>模型</th><th>接口地址</th><th>密钥</th><th>生成方式</th><th>流式</th><th></th></tr>
        </thead>
        <tbody>
          <tr v-for="config in configs" :key="config.id">
            <td>{{ config.providerName }}</td>
            <td><code>{{ config.modelName }}</code></td>
            <td class="url-cell">{{ config.apiBaseUrl }}</td>
            <td>{{ store.keyDisplay(config) }}</td>
            <td>运行时 Agent</td>
            <td>{{ config.streaming ? "是" : "否" }}</td>
            <td class="actions">
              <span v-if="config.worldId" class="hint">世界专属</span>
              <span v-else-if="selectedGlobalId === config.id" class="hint">当前全局</span>
              <button v-else class="btn btn-sm" @click="selectGlobalConfig(config)">设为当前</button>
              <button class="btn btn-sm" @click="startEdit(config)">编辑</button>
              <button class="btn btn-sm btn-icon btn-danger" title="删除" @click="pendingDelete = config">
                <Trash2 :size="14" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <section v-if="editing" class="panel editor">
      <h2>{{ configs.some((c) => c.id === editing!.id) ? "编辑配置" : "新建配置" }}</h2>

      <div class="form-grid">
        <div class="field">
          <label class="label" for="cfg-provider">服务商（适配器 ID）</label>
          <select id="cfg-provider" v-model="editing.providerName" class="select">
            <option v-for="option in adapterOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
          </select>
          <p class="hint">默认 openai-compatible；其他接口形态需由内置插件注册适配器（外链插件不支持该扩展点）。</p>
        </div>
        <div class="field">
          <label class="label" for="cfg-model">模型名称</label>
          <input id="cfg-model" v-model="editing.modelName" class="input" type="text" placeholder="gpt-4o-mini" />
        </div>
        <div class="field field-wide">
          <label class="label" for="cfg-base">API Base URL</label>
          <input id="cfg-base" v-model="editing.apiBaseUrl" class="input" type="url" placeholder="https://api.openai.com/v1" />
          <p class="hint warning-text">自定义 Base URL 存在风险：请求（含密钥）将发送至该地址，请确认服务商可信。</p>
        </div>
        <div class="field field-wide">
          <label class="label" for="cfg-key"><Key :size="13" /> API Key</label>
          <div class="key-row">
            <input id="cfg-key" v-model="keyInput" class="input" :type="showKey ? 'text' : 'password'" placeholder="留空则不更改已保存的密钥" autocomplete="off" />
            <button class="btn btn-icon" :aria-label="showKey ? '隐藏密钥' : '显示密钥'" @click="showKey = !showKey">
              <Eye v-if="!showKey" :size="16" /><EyeOff v-else :size="16" />
            </button>
          </div>
          <label class="check"><input v-model="storeLocally" type="checkbox" /> {{ isDesktop ? "本地保存（由系统密钥存储加密）" : "本地保存（以明文写入浏览器 IndexedDB；不推荐共享设备使用）" }}</label>
        </div>
        <div class="field">
          <label class="label" for="cfg-timeout">请求超时（毫秒）</label>
          <input id="cfg-timeout" v-model.number="editing.requestTimeoutMs" class="input" type="number" min="1000" step="1000" />
        </div>
        <div class="field">
          <label class="label" for="cfg-maxout">通用最大输出 Token</label>
          <input id="cfg-maxout" v-model.number="editing.maxOutputTokens" class="input" type="number" min="1" step="1" />
        </div>
        <div class="field">
          <label class="label" for="cfg-temp">Temperature（{{ editing.temperature }}）</label>
          <input id="cfg-temp" v-model.number="editing.temperature" type="range" min="0" max="2" step="0.05" />
        </div>
        <div class="field">
          <label class="label" for="cfg-topp">Top P（{{ editing.topP }}）</label>
          <input id="cfg-topp" v-model.number="editing.topP" type="range" min="0" max="1" step="0.05" />
        </div>
        <div class="field checks">
          <label class="check"><input v-model="editing.streaming" type="checkbox" /> 流式输出</label>
          <label class="check"><input v-model="editing.jsonMode" type="checkbox" /> JSON 输出模式</label>
        </div>
        <div class="field">
          <label class="label" for="cfg-ctx">上下文窗口（可选）</label>
          <input id="cfg-ctx" v-model.number="editing.modelProfile.contextWindow" class="input" type="number" min="1000" step="1000" placeholder="未知" />
        </div>
        <div class="field">
          <label class="label" for="cfg-cache">Prompt 缓存能力</label>
          <select id="cfg-cache" v-model="editing.cacheConfig.supportsCaching" class="select">
            <option value="unknown">未知</option>
            <option :value="true">支持</option>
            <option :value="false">不支持</option>
          </select>
        </div>
        <div class="field field-wide">
          <label class="label">运行时 Agent</label>
          <p class="hint">对白、世界后果、NPC 决策与旁白按依赖分工，缺少信息时自主查询记忆与实例 ID，再继续请求。复杂回合受统一轮次、token 与耗时预算约束。</p>
        </div>
        <div class="field field-wide reasoning-settings">
          <h3 class="field-wide">每回合共享 Agent 额度</h3>
          <p class="hint field-wide">留空使用默认值，可按需调大或调小。各 Agent、工具调用及重试共享回合额度；Token 预算会按输入估算和输出上限预留，必须大于各任务的单次输出上限，否则保存会被拒绝。增大额度可能增加等待时间和费用。</p>
          <p v-if="budgetConflicts.length" class="hint warning-text field-wide">
            Token 预算（{{ editing.agentConfig?.maxTotalTokens }}）不高于这些任务的单次输出上限：
            {{ budgetConflicts.map((item) => `${AI_TASK_LABELS[item.task]} ${item.outputTokens}`).join("、") }}。
            这些请求会在发出前被拒绝，请求日志里不会留下记录，保存时也会被校验收拦。请把预算提高到「输入估算 + 输出上限」之上，或降低对应任务的输出上限。
          </p>
          <div v-for="field in agentLimitFields" :key="field.key" class="field">
            <label class="label" :for="`cfg-agent-${field.key}`">{{ field.label }}</label>
            <input :id="`cfg-agent-${field.key}`" class="input" type="number" min="1" step="1" :max="field.key === 'maxDurationMs' ? MAX_AGENT_DURATION_MS : undefined" :value="editing.agentConfig?.[field.key] ?? ''" :placeholder="`默认 ${DEFAULT_AGENT_LIMITS[field.key]}`" @input="setAgentLimit(field.key, $event)" />
          </div>
          <h3 class="field-wide">各 Agent 输出额度</h3>
          <p class="hint field-wide">各任务留空时跟随通用上限；世界生成留空时至少使用 4000。填写的额度可高于通用上限，是单次请求的输出上限，仍受服务商模型、上下文窗口及回合共享额度限制。旁白目标字数可在世界编辑器的「叙事 → 描述长度」中调整。</p>
          <div v-for="task in AI_TEXT_TASKS" :key="`maxout-${task}`" class="field">
            <label class="label" :for="`cfg-maxout-${task}`">{{ AI_TASK_LABELS[task] }}最大输出 Token</label>
            <input :id="`cfg-maxout-${task}`" class="input" type="number" min="1" step="1" :value="editing.taskMaxOutputTokens?.[task] ?? ''" placeholder="跟随通用设置" @input="setTaskMaxOutputTokens(task, $event)" />
          </div>
          <h3 class="field-wide">对话长度与人数</h3>
          <p class="hint field-wide">留空时每条最多 300 字、每回合最多 3 人；实际人数还受对话密度、在场角色和 Agent 回合预算影响。</p>
          <div class="field">
            <label class="label" for="cfg-dialogue-speakers">每回合最多说话人数</label>
            <input id="cfg-dialogue-speakers" class="input" type="number" min="1" max="20" step="1" :value="editing.dialogueMaxSpeakers ?? ''" placeholder="默认 3" @input="setDialogueLimit('dialogueMaxSpeakers', $event)" />
          </div>
          <div class="field">
            <label class="label" for="cfg-dialogue-length">每条台词最多字数</label>
            <input id="cfg-dialogue-length" class="input" type="number" min="1" max="2000" step="1" :value="editing.dialogueMaxCharacters ?? ''" placeholder="默认 300" @input="setDialogueLimit('dialogueMaxCharacters', $event)" />
          </div>
          <h3 class="field-wide">各 Agent 模型与思考强度</h3>
          <div class="field">
            <label class="label" for="cfg-reasoning-default">通用思考强度</label>
            <select id="cfg-reasoning-default" class="select" :value="editing.reasoningEffort ?? ''" @change="setDefaultReasoningEffort">
              <option value="">服务商默认</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option>
            </select>
          </div>
          <div v-for="task in AI_TASKS" :key="task" class="field">
            <label class="label" :for="`cfg-model-${task}`">{{ AI_TASK_LABELS[task] }}模型</label>
            <input :id="`cfg-model-${task}`" class="input" type="text" :value="editing.taskModels?.[task] ?? ''" :placeholder="`跟随 ${editing.modelName || '通用模型'}`" @change="setTaskModel(task, $event)" />
          </div>
          <div v-for="task in AI_TASKS" :key="`reasoning-${task}`" class="field">
            <label class="label" :for="`cfg-reasoning-${task}`">{{ AI_TASK_LABELS[task] }}思考强度</label>
            <select :id="`cfg-reasoning-${task}`" class="select" :value="editing.taskReasoningEffort?.[task] ?? ''" @change="setTaskReasoningEffort(task, $event)">
              <option value="">跟随通用设置</option><option value="provider-default">服务商默认</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option>
            </select>
          </div>
          <label class="check memory-auto-check"><input v-model="editing.memoryAutoManagement" type="checkbox" /> 按世界档位定期自动维护记忆</label>
          <label class="check memory-auto-check"><input v-model="editing.aiSummaries" type="checkbox" /> 使用 AI 生成定期记忆摘要</label>
          <label class="check memory-auto-check"><input v-model="editing.aiEmbeddings" type="checkbox" /> 使用语义向量增强记忆检索</label>
          <p class="hint field-wide">任务模型使用上方同一服务商、接口地址与密钥；价格按当前模型档案估算，覆盖模型价格未知时显示未知。摘要和向量会把记忆内容发送给你配置的 AI 服务；摘要只辅助检索，不是权威事实，向量检索要求服务商支持 OpenAI 兼容的 /embeddings 接口。自动维护按世界档位定期调整记忆检索等级和标签，并尝试修复可验证的来源引用，不会改写或删除原始事件。思考强度以 reasoning_effort 参数发送；部分模型或兼容服务商可能不支持。回合失败后的反思或上下文纠错按世界设置处理。</p>
        </div>
      </div>

      <div class="editor-actions">
        <button class="btn" :disabled="testing" @click="runTest">
          {{ testing ? "测试中…" : "测试连接" }}
        </button>
        <div class="spacer"></div>
        <button class="btn" @click="cancelEdit">取消</button>
        <button class="btn btn-primary" @click="save">保存配置</button>
      </div>
      <p class="hint">连接测试仅验证通用模型的基础非流式聊天，不验证流式、JSON、任务模型或向量能力。</p>

      <div v-if="testResult" class="test-result" :class="testResult.ok ? 'ok' : 'fail'">
        <CheckCircle2 v-if="testResult.ok" :size="16" />
        <XCircle v-else :size="16" />
        <span>{{ testResult.message }}（{{ testResult.latencyMs }}ms）</span>
      </div>
    </section>

    <transition name="fade">
      <div v-if="pendingDelete" class="modal-mask" @click.self="pendingDelete = null">
        <div class="modal panel" role="dialog" aria-modal="true">
          <h3>删除配置</h3>
          <p>确定删除服务商配置「{{ pendingDelete.providerName }} / {{ pendingDelete.modelName }}」？IndexedDB 中本地保存的密钥会随配置一并删除。</p>
          <div class="modal-actions">
            <button class="btn" @click="pendingDelete = null">取消</button>
            <button class="btn btn-danger" @click="confirmDelete">确认删除</button>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.ai-settings {
  max-width: 960px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.page-header h1 {
  font-size: var(--text-2xl);
  margin-bottom: var(--space-2);
}

.security-note {
  padding: var(--space-5);
  border-color: rgba(229, 180, 92, 0.35);
}

.security-note h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  color: var(--warning);
  margin-bottom: var(--space-3);
}

.security-note ul {
  margin: 0;
  padding-left: var(--space-5);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.config-list,
.editor {
  padding: var(--space-5);
}

.list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-4);
}

.list-header h2,
.editor h2 {
  font-size: var(--text-lg);
}

.config-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.config-table th {
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.config-table td {
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.config-table code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent);
}

.url-cell {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
}

.actions {
  display: flex;
  gap: var(--space-2);
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-4);
}

.field-wide {
  grid-column: 1 / -1;
}

.reasoning-settings {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
}

.reasoning-settings .field-wide,
.memory-auto-check {
  grid-column: 1 / -1;
}

.reasoning-settings > .hint {
  margin: 0;
}

.checks {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  justify-content: center;
}

.check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.key-row {
  display: flex;
  gap: var(--space-2);
}

.warning-text {
  color: var(--warning);
}

.editor-actions {
  display: flex;
  gap: var(--space-3);
  margin-top: var(--space-5);
  align-items: center;
}

.spacer {
  flex: 1;
}

.test-result {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-4);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
}

.test-result.ok {
  color: var(--success);
  background: var(--success-dim);
}

.test-result.fail {
  color: var(--danger);
  background: var(--danger-dim);
}

.modal-mask {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  background: rgba(0, 0, 0, 0.6);
  display: grid;
  place-items: center;
  padding: var(--space-4);
}

.modal {
  max-width: 440px;
  padding: var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.modal p {
  color: var(--text-secondary);
  font-size: var(--text-sm);
  margin: 0;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-3);
}

@media (max-width: 720px) {
  .form-grid {
    grid-template-columns: 1fr;
  }
  .reasoning-settings { grid-template-columns: 1fr; }
}
</style>
