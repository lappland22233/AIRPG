<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import {
  FolderDown,
  Upload,
  Download,
  Camera,
  GitBranch,
  History,
  ShieldCheck,
  Wrench,
  Layers,
  MapPin,
  ScrollText,
} from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { saveService } from "@/modules/save/save-service";
import type { RepairPlan } from "@/modules/save/integrity-service";
import { listTimelineRows, loadHead, type TimelineRow } from "@/modules/save/save-query";
import type { GameStateHead, ImportValidation, SaveDiagnostics, Snapshot, TimelineMeta } from "@/types";

const store = useWorldStore();
const game = useGameStore();
const router = useRouter();
const { showError, showSuccess } = useToast();

const worlds = computed(() => store.worlds);
const selectedWorldId = ref<string | null>(null);
const timelines = ref<TimelineRow[]>([]);
const selectedTimelineId = ref<string | null>(null);
const selectedHead = ref<GameStateHead | null>(null);
const snapshots = ref<Snapshot[]>([]);
const diagnostics = ref<SaveDiagnostics | null>(null);
const loading = ref(false);
const busy = ref(false);
const seqInput = ref<number>(0);

const pendingRollbackSeq = ref<number | null>(null);
const importPreview = ref<{ validation: ImportValidation; json: string } | null>(null);
const importing = ref(false);
/** 待确认的修复计划（P1-3：修复会不可逆删除尾部历史，必须先备份 + 二次确认） */
const pendingRepair = ref<RepairPlan | null>(null);
const repairing = ref(false);

const selectedTimeline = computed(() => timelines.value.find((t) => t.meta.id === selectedTimelineId.value) ?? null);
const selectedRoleplay = computed(() => selectedTimeline.value?.meta.mode === "roleplay");
const triggerLabels: Record<string, string> = {
  periodic: "周期",
  quest_major: "任务节点",
  character_death: "角色死亡",
  ruleset_change: "规则变更",
  faction_change: "阵营变化",
  manual: "手动",
};

onMounted(async () => {
  await store.loadWorlds();
  if (worlds.value.length > 0) {
    selectedWorldId.value = worlds.value[0].id;
    await loadTimelines();
  }
});

async function onWorldChange(): Promise<void> {
  selectedTimelineId.value = null;
  await loadTimelines();
}

async function selectTimeline(id: string): Promise<void> {
  selectedTimelineId.value = id;
  await loadDetail();
}

async function loadTimelines(): Promise<void> {
  if (!selectedWorldId.value) {
    timelines.value = [];
    return;
  }
  loading.value = true;
  try {
    // P2-15：时间线列表（含回合数/事件数/主时间线标记）由查询服务汇总，视图不直连仓库
    const rows = await listTimelineRows(selectedWorldId.value);
    timelines.value = rows;
    if (!selectedTimelineId.value || !rows.some((r) => r.meta.id === selectedTimelineId.value)) {
      selectedTimelineId.value = rows[0]?.meta.id ?? null;
    }
    await loadDetail();
  } catch (e) {
    showError(`读取存档失败：${(e as Error).message}`);
  } finally {
    loading.value = false;
  }
}

async function loadDetail(): Promise<void> {
  diagnostics.value = null;
  if (!selectedTimelineId.value || !selectedWorldId.value) {
    selectedHead.value = null;
    snapshots.value = [];
    return;
  }
  snapshots.value = (await saveService.listSnapshots(selectedTimelineId.value)).sort((a, b) => b.seq - a.seq);
  selectedHead.value = (await loadHead(selectedWorldId.value, selectedTimelineId.value)) ?? null;
  seqInput.value = selectedHead.value?.lastEventSeq ?? 0;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function run(action: () => Promise<string | void>, successMessage?: string): Promise<void> {
  busy.value = true;
  try {
    const message = await action();
    if (successMessage || message) showSuccess((message as string) ?? successMessage!);
    await loadTimelines();
  } catch (e) {
    showError((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function doExport(): Promise<void> {
  if (!selectedWorldId.value || !selectedTimelineId.value) return;
  busy.value = true;
  try {
    const json = await saveService.exportSaveJson(selectedWorldId.value, selectedTimelineId.value);
    const worldName = worlds.value.find((w) => w.id === selectedWorldId.value)?.name ?? "world";
    downloadJson(`${worldName}-${selectedTimelineId.value}.json`, json);
    showSuccess("存档已导出（不含 API 密钥）");
  } catch (e) {
    showError((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function doManualSnapshot(): Promise<void> {
  if (!selectedWorldId.value || !selectedTimelineId.value) return;
  await run(async () => {
    await saveService.createManualSnapshot(selectedWorldId.value!, selectedTimelineId.value!);
    return "已创建快照";
  });
}

async function doCheckIntegrity(): Promise<void> {
  if (!selectedWorldId.value || !selectedTimelineId.value) return;
  busy.value = true;
  try {
    diagnostics.value = await saveService.checkIntegrity(selectedWorldId.value, selectedTimelineId.value);
    showSuccess(diagnostics.value.ok ? "完整性检查通过" : "发现完整性问题");
  } catch (e) {
    showError((e as Error).message);
  } finally {
    busy.value = false;
  }
}

/**
 * 修复入口（两步）：
 * 1) 先取只读修复计划 → 展示「会删除什么」并等待玩家确认；
 * 2) 确认后先导出备份 JSON（导出失败即中止），再执行修复。
 */
async function doRepair(): Promise<void> {
  if (!selectedWorldId.value || !selectedTimelineId.value) return;
  busy.value = true;
  try {
    const plan = await saveService.planRepair(selectedWorldId.value, selectedTimelineId.value);
    if (!plan.needed) {
      showSuccess("无需修复：未发现跳号或摘要不符的快照");
      return;
    }
    pendingRepair.value = plan;
  } catch (e) {
    showError((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function confirmRepair(): Promise<void> {
  const plan = pendingRepair.value;
  const worldId = selectedWorldId.value;
  if (!plan || !worldId || plan.timelineId !== selectedTimelineId.value) return;
  const timelineId = plan.timelineId;
  repairing.value = true;
  try {
    // 备份失败必须中止：修复会不可逆删除事件与快照
    const json = await saveService.exportSaveJson(worldId, timelineId);
    const worldName = worlds.value.find((w) => w.id === worldId)?.name ?? "world";
    downloadJson(`${worldName}-${timelineId}-repair-backup.json`, json);
    const report = await saveService.repair(worldId, timelineId);
    if (report.repaired?.removedEvents) invalidateLoadedTimeline(worldId, timelineId);
    diagnostics.value = report;
    pendingRepair.value = null;
    showSuccess(
      report.repaired
        ? `已修复：删除事件 ${report.repaired.removedEvents} · 记忆 ${report.repaired.removedMemories} · 快照 ${report.repaired.removedSnapshots}（备份已下载）`
        : "已清理摘要不符的快照（备份已下载）",
    );
    await loadTimelines();
  } catch (e) {
    showError(`修复已中止：${(e as Error).message}`);
  } finally {
    repairing.value = false;
  }
}

async function doBranch(seq: number): Promise<void> {
  if (!selectedWorldId.value || !selectedTimelineId.value) return;
  const label = window.prompt("分支名称", `分支 @${seq}`);
  if (label === null) return;
  await run(async () => {
    const branch = await saveService.branch(selectedWorldId.value!, selectedTimelineId.value!, seq, { label: label || undefined });
    selectedTimelineId.value = branch.id;
    return `已创建分支 @${seq}`;
  });
}

function requestRollback(seq: number): void {
  pendingRollbackSeq.value = seq;
}

async function confirmRollback(): Promise<void> {
  const seq = pendingRollbackSeq.value;
  const worldId = selectedWorldId.value;
  const timelineId = selectedTimelineId.value;
  pendingRollbackSeq.value = null;
  if (seq === null || !worldId || !timelineId) return;
  await run(async () => {
    const result = await saveService.rollback(worldId, timelineId, seq);
    invalidateLoadedTimeline(worldId, timelineId);
    const proposals = result.removedProposals ?? 0;
    return `已回档到 seq ${result.restoredSeq}（删除 ${result.removedEvents} 个事件${proposals > 0 ? `、清理 ${proposals} 条待确认提议` : ""}）`;
  });
}

function invalidateLoadedTimeline(worldId: string, timelineId: string): void {
  if (game.worldId === worldId && game.timelineId === timelineId) game.reset();
}

function downloadJson(filename: string, text: string): void {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

async function onImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    const outcome = await saveService.validateSaveJson(text);
    if (!outcome.validation.ok) {
      showError(`存档校验失败：${outcome.validation.errors.slice(0, 3).join("；")}`);
      return;
    }
    importPreview.value = { validation: outcome.validation, json: text };
  } catch (e) {
    showError((e as Error).message);
  }
}

async function confirmImport(): Promise<void> {
  if (!importPreview.value) return;
  importing.value = true;
  try {
    const result = await saveService.importSaveFile(importPreview.value.json);
    showSuccess(`导入成功${result.renamed ? "（世界已重命名为副本）" : ""}`);
    importPreview.value = null;
    await store.loadWorlds();
    selectedWorldId.value = result.worldId;
    await loadTimelines();
    selectedTimelineId.value = result.timelineId;
    await loadDetail();
  } catch (e) {
    showError((e as Error).message);
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <div class="save-view">
    <header class="page-header">
      <h1><FolderDown :size="22" /> 存档管理</h1>
      <p class="hint">
        存档基于事件溯源：快照 + 增量事件回放。支持回档（截断到指定 seq）、分支（从某 seq 派生新时间线）、
        完整性与损坏修复、全量导入导出。导出文件不含 API 密钥。
      </p>
    </header>

    <section class="toolbar panel">
      <div class="field world-picker">
        <label class="label" for="save-world">选择世界</label>
        <select id="save-world" v-model="selectedWorldId" class="select" @change="onWorldChange">
          <option v-for="w in worlds" :key="w.id" :value="w.id">{{ w.name }}</option>
          <option v-if="worlds.length === 0" :value="null" disabled>（暂无世界）</option>
        </select>
      </div>
      <label class="btn import-btn">
        <Upload :size="15" /> 导入存档
        <input type="file" accept="application/json,.json" hidden @change="onImportFile" />
      </label>
    </section>

    <div v-if="loading" class="empty-state">正在读取存档…</div>

    <template v-else-if="timelines.length > 0">
      <section class="timelines">
        <h2><Layers :size="16" /> 时间线（{{ timelines.length }}）</h2>
        <div class="timeline-list">
          <button
            v-for="row in timelines"
            :key="row.meta.id"
            class="timeline-card panel"
            :class="{ selected: row.meta.id === selectedTimelineId }"
            @click="selectTimeline(row.meta.id)"
          >
            <div class="tl-head">
              <span class="chip" :class="row.isMain || row.meta.mode === 'roleplay' ? 'chip-accent' : 'chip-info'">
                {{ row.meta.mode === "roleplay" ? "纯角色扮演" : row.isMain ? "主时间线" : "分支" }}
              </span>
              <span v-if="row.meta.mode !== 'roleplay' || (row.meta.label && row.meta.label !== '纯角色扮演')" class="tl-label">{{ row.meta.label ?? row.meta.id }}</span>
            </div>
            <div class="tl-meta">
              <span v-if="row.meta.mode !== 'roleplay'">回合 {{ row.turnCount }}</span>
              <span>事件 {{ row.eventCount }}</span>
              <span v-if="row.meta.parentTimelineId">分支自 seq {{ row.meta.branchFromSeq }}</span>
            </div>
            <div v-if="row.summary && row.meta.mode !== 'roleplay'" class="tl-summary">
              <span v-if="row.summary.locationName" class="summary-pill"><MapPin :size="12" /> {{ row.summary.locationName }}</span>
              <span v-if="row.summary.playerLevel" class="summary-pill">Lv{{ row.summary.playerLevel }}<template v-if="row.summary.playerMaxHp"> · {{ Math.round((row.summary.playerHp ?? 0) / row.summary.playerMaxHp * 100) }}% 生命</template></span>
              <span v-if="row.summary.activeQuestsCount" class="summary-pill"><ScrollText :size="12" /> {{ row.summary.activeQuestsCount }} 个进行中任务</span>
            </div>
          </button>
        </div>
      </section>

      <section v-if="selectedTimeline" class="detail panel">
        <div class="detail-head">
          <div>
            <h2>{{ selectedTimeline.meta.label ?? (selectedRoleplay ? "纯角色扮演" : selectedTimeline.meta.id) }}</h2>
            <p class="hint">
              当前 seq {{ selectedHead?.lastEventSeq ?? 0 }}
              <template v-if="!selectedRoleplay">
                · 回合 {{ selectedHead?.turnCount ?? 0 }} · 世界时间 {{ selectedHead?.worldTime ?? 0 }}
                · 规则版本 v{{ selectedHead?.rulesetVersion ?? "-" }}
              </template>
            </p>
          </div>
          <div class="detail-actions">
            <button class="btn btn-primary btn-sm" :disabled="busy || !selectedHead" @click="router.push({ name: 'game', params: { worldId: selectedWorldId }, query: { timeline: selectedTimelineId } })">继续此时间线</button>
            <button class="btn btn-sm" :disabled="busy" @click="doExport"><Download :size="14" /> 导出</button>
            <button class="btn btn-sm" :disabled="busy" @click="doManualSnapshot"><Camera :size="14" /> 快照</button>
            <button class="btn btn-sm" :disabled="busy" @click="doCheckIntegrity"><ShieldCheck :size="14" /> 完整性</button>
            <button class="btn btn-sm" :disabled="busy" @click="doRepair"><Wrench :size="14" /> 修复</button>
          </div>
        </div>

        <div class="seq-row">
          <div class="field">
            <label class="label" for="seq-input">指定 seq（回档 / 分支）</label>
            <input id="seq-input" v-model.number="seqInput" class="input" type="number" min="0" :max="selectedHead?.lastEventSeq ?? 0" />
          </div>
          <button class="btn btn-sm" :disabled="busy" @click="requestRollback(seqInput)">
            <History :size="14" /> 回档到 seq
          </button>
          <button class="btn btn-sm" :disabled="busy" @click="doBranch(seqInput)">
            <GitBranch :size="14" /> 派生分支
          </button>
        </div>

        <div v-if="diagnostics" class="diagnostics">
          <div class="diag-head">
            <span class="chip" :class="diagnostics.ok ? 'chip-success' : 'chip-danger'">
              {{ diagnostics.ok ? "完整性正常" : "存在错误" }}
            </span>
            <span v-if="diagnostics.repaired" class="chip chip-warning">
              已修复：事件 {{ diagnostics.repaired.removedEvents }} · 记忆 {{ diagnostics.repaired.removedMemories }} · 快照 {{ diagnostics.repaired.removedSnapshots }}
            </span>
          </div>
          <ul v-if="diagnostics.problems.length > 0">
            <li v-for="(p, i) in diagnostics.problems.slice(0, 20)" :key="i">
              <span class="chip" :class="p.severity === 'error' ? 'chip-danger' : 'chip-warning'">{{ p.severity }}</span>
              <code>{{ p.code }}</code> {{ p.detail }}
            </li>
          </ul>
          <p v-else class="hint">未发现问题。</p>
        </div>

        <h3><Camera :size="15" /> 快照（{{ snapshots.length }}）</h3>
        <table class="snapshot-table">
          <thead>
            <tr>
              <th>seq</th>
              <th v-if="!selectedRoleplay">回合</th>
              <th>触发</th>
              <th v-if="!selectedRoleplay">规则版本</th>
              <th>创建时间</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in snapshots" :key="s.id">
              <td>{{ s.seq }}</td>
              <td v-if="!selectedRoleplay">{{ s.turnCount }}</td>
              <td><span class="chip">{{ triggerLabels[s.trigger] ?? s.trigger }}</span></td>
              <td v-if="!selectedRoleplay">v{{ s.rulesetVersion }}</td>
              <td>{{ formatTime(s.createdAt) }}</td>
              <td class="row-actions">
                <button class="btn btn-ghost btn-sm" :disabled="busy" @click="requestRollback(s.seq)">
                  <History :size="13" /> 回档
                </button>
                <button class="btn btn-ghost btn-sm" :disabled="busy" @click="doBranch(s.seq)">
                  <GitBranch :size="13" /> 分支
                </button>
              </td>
            </tr>
            <tr v-if="snapshots.length === 0">
              <td :colspan="selectedRoleplay ? 4 : 6" class="hint">
                {{ selectedRoleplay ? "尚无快照。可手动创建。" : "尚无快照。手动创建或完成 25 回合后自动生成。" }}
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>

    <div v-else class="empty-state panel">
      <FolderDown :size="40" />
      <p>该世界尚无时间线。</p>
      <p class="hint">开始冒险后会自动创建主时间线；也可通过「导入存档」载入完整进度。</p>
    </div>

    <transition name="fade">
      <div v-if="pendingRollbackSeq !== null" class="modal-mask" @click.self="pendingRollbackSeq = null">
        <div class="modal panel" role="dialog" aria-modal="true">
          <h3>回档确认</h3>
          <p>
            将时间线截断到 seq <strong>{{ pendingRollbackSeq }}</strong>，删除其后的事件、快照、记忆与叙事历史，
            并重建权威状态。此操作不可撤销。
          </p>
          <div class="modal-actions">
            <button class="btn" @click="pendingRollbackSeq = null">取消</button>
            <button class="btn btn-danger" @click="confirmRollback">确认回档</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="pendingRepair" class="modal-mask" @click.self="pendingRepair = null">
        <div class="modal panel" role="dialog" aria-modal="true">
          <h3>修复确认</h3>
          <p>
            修复会<strong>不可逆删除</strong>断裂点之后的历史：事件
            <strong>{{ pendingRepair.removedEventCount }}</strong> 个、快照
            <strong>{{ pendingRepair.staleSnapshotIds.length }}</strong> 个（含摘要不符的快照）。
            确认后将先自动下载一份完整存档备份，再执行修复。
          </p>
          <div v-if="pendingRepair.chainProblems.length > 0" class="diag-list">
            <p class="hint">事件链跳号（截断可修）：</p>
            <ul>
              <li v-for="(problem, index) in pendingRepair.chainProblems.slice(0, 5)" :key="`chain-${index}`">{{ problem }}</li>
            </ul>
          </div>
          <div v-if="pendingRepair.contentProblems.length > 0" class="diag-list">
            <p class="hint">内容损坏（引用/状态机/知识，截断不一定能修好）：</p>
            <ul>
              <li v-for="(problem, index) in pendingRepair.contentProblems.slice(0, 5)" :key="`content-${index}`">
                {{ problem.code }}：{{ problem.detail }}
              </li>
            </ul>
          </div>
          <div class="modal-actions">
            <button class="btn" :disabled="repairing" @click="pendingRepair = null">取消</button>
            <button class="btn btn-danger" :disabled="repairing" @click="confirmRepair">
              {{ repairing ? "修复中…" : "备份并修复" }}
            </button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="importPreview" class="modal-mask" @click.self="importPreview = null">
        <div class="modal panel" role="dialog" aria-modal="true">
          <h3>导入预览</h3>
          <ul class="preview-list">
            <li>世界：{{ importPreview.validation.preview?.worldName }}</li>
            <li>回合：{{ importPreview.validation.preview?.turnCount }}</li>
            <li>事件：{{ importPreview.validation.preview?.eventCount }}</li>
            <li>时间线：{{ importPreview.validation.preview?.timelineCount }}</li>
            <li>格式版本：{{ importPreview.validation.preview?.formatVersion }}</li>
          </ul>
          <p v-if="importPreview.validation.warnings.length > 0" class="hint">
            {{ importPreview.validation.warnings.join("；") }}
          </p>
          <div class="modal-actions">
            <button class="btn" :disabled="importing" @click="importPreview = null">取消</button>
            <button class="btn btn-primary" :disabled="importing" @click="confirmImport">
              {{ importing ? "导入中…" : "确认导入" }}
            </button>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.save-view {
  max-width: 1000px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.page-header h1 {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--text-2xl);
  margin-bottom: var(--space-2);
}

.toolbar {
  display: flex;
  align-items: flex-end;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
  flex-wrap: wrap;
}

.world-picker {
  min-width: 260px;
}

.import-btn {
  cursor: pointer;
}

.timelines h2,
.detail h3 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.timeline-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: var(--space-3);
}

.timeline-card {
  text-align: left;
  padding: var(--space-4);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  color: inherit;
  font: inherit;
  transition: border-color var(--transition-fast), transform var(--transition-fast);
}

.timeline-card:hover {
  border-color: var(--border-strong);
  transform: translateY(-1px);
}

.timeline-card.selected {
  border-color: var(--accent);
  box-shadow: var(--glow-accent);
}

.tl-summary {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-top: var(--space-1);
}

.summary-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: var(--text-xs);
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--text-muted);
  border: 1px solid var(--border-subtle);
}

.tl-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.tl-label {
  font-weight: 600;
  font-size: var(--text-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tl-meta {
  display: flex;
  gap: var(--space-3);
  font-size: var(--text-xs);
  color: var(--text-muted);
  flex-wrap: wrap;
}

.detail {
  padding: var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.detail-head {
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
}

.detail-head h2 {
  font-size: var(--text-lg);
  margin-bottom: var(--space-1);
}

.detail-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.seq-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.seq-row .field {
  max-width: 200px;
}

.diagnostics {
  padding: var(--space-3) var(--space-4);
  background: var(--bg-inset);
  border-radius: var(--radius-md);
}

.diag-head {
  display: flex;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  flex-wrap: wrap;
}

.diagnostics ul {
  margin: 0;
  padding-left: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.diagnostics code {
  font-family: var(--font-mono);
  color: var(--accent);
}

.snapshot-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.snapshot-table th {
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.snapshot-table td {
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.row-actions {
  display: flex;
  gap: var(--space-1);
  justify-content: flex-end;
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
  max-width: 460px;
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

.preview-list {
  margin: 0;
  padding-left: var(--space-5);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-3);
}
</style>
