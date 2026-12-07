<script setup lang="ts">
import {
  computed, onMounted, ref, watch
} from 'vue';
import { useStore } from 'vuex';
import { useRoute } from 'vue-router';
import Loading from '@shell/components/Loading.vue';
import LabeledSelect from '@shell/components/form/LabeledSelect.vue';
import { NAMESPACE, NETWORK_POLICY, WORKLOAD_TYPES } from '@shell/config/types';
import { useTranslation } from '../utils/i18n';
import {
  evaluate, type Graph, type GraphEdge, type LabelSet, type NetworkPolicy, type WorkloadLike
} from '../utils/netpol';

const store = useStore();
const route = useRoute();
const t = useTranslation();

// Landscape viewBox so the drawing uses the width it is given rather than
// forcing a tall, nearly-square canvas.
const NODE_R = 30;
const VIEW_W = 780;
const VIEW_H = 440;

const loading = ref(true);
const namespace = ref<string>('');
const selected = ref<string>('');
const showBlocked = ref(true);

const namespaces = ref<{ name: string; labels: LabelSet }[]>([]);
const workloads = ref<WorkloadLike[]>([]);
const policies = ref<NetworkPolicy[]>([]);

const canRead = computed(() => !!store.getters['cluster/schemaFor'](NETWORK_POLICY));

async function load() {
  loading.value = true;

  try {
    const [ns, deployments, statefulSets, daemonSets, nps] = await Promise.all([
      store.dispatch('cluster/findAll', { type: NAMESPACE }),
      store.dispatch('cluster/findAll', { type: WORKLOAD_TYPES.DEPLOYMENT }),
      store.dispatch('cluster/findAll', { type: WORKLOAD_TYPES.STATEFUL_SET }),
      store.dispatch('cluster/findAll', { type: WORKLOAD_TYPES.DAEMON_SET }),
      store.dispatch('cluster/findAll', { type: NETWORK_POLICY }),
    ]);

    namespaces.value = (ns || [])
      .map((n: { metadata: { name: string; labels?: LabelSet } }) => ({
        name:   n.metadata.name,
        labels: n.metadata.labels || {},
      }))
      .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));

    workloads.value = [...(deployments || []), ...(statefulSets || []), ...(daemonSets || [])];
    policies.value = nps || [];

    if (!namespace.value) {
      // Open on something worth looking at: prefer a namespace that has policies,
      // then the one with the most workloads.
      const counts = new Map<string, number>();

      for (const w of workloads.value) {
        const key = w.metadata.namespace || '';

        counts.set(key, (counts.get(key) || 0) + 1);
      }

      const policed = new Set(policies.value.map((p) => p.metadata.namespace || ''));
      const best = [...counts.entries()].sort((a, b) => {
        return (Number(policed.has(b[0])) - Number(policed.has(a[0]))) || (b[1] - a[1]);
      })[0];

      namespace.value = best?.[0] || namespaces.value[0]?.name || '';
    }
  } finally {
    loading.value = false;
  }
}

onMounted(load);
watch(namespace, () => {
  selected.value = '';
});

const graph = computed<Graph>(() => {
  const ns = namespace.value;
  const nsLabels = namespaces.value.find((n) => n.name === ns)?.labels || {};

  return evaluate(
    ns,
    workloads.value.filter((w) => w.metadata.namespace === ns),
    policies.value.filter((p) => p.metadata.namespace === ns),
    nsLabels
  );
});

interface Placed { id: string; name: string; x: number; y: number; uncovered: boolean }

const placed = computed<Placed[]>(() => {
  const nodes = graph.value.nodes;
  const count = nodes.length || 1;
  const radius = count <= 2 ? 90 : Math.min(150, 58 + count * 15);

  return nodes.map((n, i) => {
    const angle = (i / count) * Math.PI * 2 - Math.PI / 2;

    return {
      id:        n.id,
      name:      n.name,
      x:         VIEW_W / 2 + radius * Math.cos(angle),
      y:         VIEW_H / 2 + radius * Math.sin(angle),
      uncovered: n.selectedBy.length === 0,
    };
  });
});

const byId = computed(() => Object.fromEntries(placed.value.map((p) => [p.id, p])));

const visibleEdges = computed(() => graph.value.edges
  // Selecting a node narrows the graph to that node's connections...
  .filter((e) => !selected.value || e.from === selected.value || e.to === selected.value)
  // ...and the toggle then applies in both modes, so it always does something.
  .filter((e) => e.allowed || e.asymmetric || showBlocked.value));

/** One of three states, shared by the edge colour, the legend and the pills. */
function stateOf(e: GraphEdge): 'allowed' | 'asymmetric' | 'blocked' {
  if (e.allowed) {
    return 'allowed';
  }

  return e.asymmetric ? 'asymmetric' : 'blocked';
}

function edgeClass(e: GraphEdge): string {
  return `edge-${ stateOf(e) }`;
}

function pillLabel(e: GraphEdge): string {
  return t(`hackweek2026.status.${ stateOf(e) }`);
}

/** Curved path, trimmed to the node edge so the arrowhead sits outside the circle. */
function edgePath(e: GraphEdge): string {
  const a = byId.value[e.from];
  const b = byId.value[e.to];

  if (!a || !b) {
    return '';
  }

  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;

  const start = { x: a.x + ux * NODE_R, y: a.y + uy * NODE_R };
  const end = { x: b.x - ux * (NODE_R + 8), y: b.y - uy * (NODE_R + 8) };

  // Bow the curve sideways so A->B and B->A stay distinguishable.
  const offset = 16;
  const cx = (start.x + end.x) / 2 - uy * offset;
  const cy = (start.y + end.y) / 2 + ux * offset;

  return `M ${ start.x } ${ start.y } Q ${ cx } ${ cy } ${ end.x } ${ end.y }`;
}

const selectedNode = computed(() => graph.value.nodes.find((n) => n.id === selected.value));
const outbound = computed(() => graph.value.edges.filter((e) => e.from === selected.value));
const inbound = computed(() => graph.value.edges.filter((e) => e.to === selected.value));

function pick(id: string) {
  selected.value = selected.value === id ? '' : id;
}

const clusterId = computed(() => String(route.params.cluster || store.getters.clusterId || 'local'));

/** Deep link to the NetworkPolicy detail page in Cluster Explorer. */
function policyLink(name: string) {
  return `/c/${ clusterId.value }/explorer/${ NETWORK_POLICY }/${ namespace.value }/${ name }`;
}

interface Half {
  key: string;
  label: string;
  ok: boolean;
  /** Prefix before the rule links: "allowed by" or "blocked by". */
  prefix: string;
  rules: string[];
  note: string;
}

/**
 * Split a connection into its two halves so it is obvious which rule governs
 * which side - that is the whole reason a connection can fail silently, and
 * the only way to answer "blocked by what?".
 */
function halves(e: GraphEdge): Half[] {
  const describeHalf = (
    key: string,
    label: string,
    ok: boolean,
    allowedBy: string[],
    blockedBy: string[]
  ): Half => {
    // A side that is denied is always denied *by* something - the rule that
    // selected it and then did not list this peer. Name it rather than
    // saying "no rule allows this", which explains nothing.
    const rules = ok ? allowedBy : blockedBy;

    return {
      key,
      label,
      ok,
      prefix: rules.length
        ? t(ok ? 'hackweek2026.panel.allowedBy' : 'hackweek2026.panel.blockedBy')
        : '',
      rules,
      note:   rules.length
        ? ''
        : t(ok ? 'hackweek2026.panel.unrestricted' : 'hackweek2026.panel.noRule'),
    };
  };

  return [
    describeHalf(
      'send', t('hackweek2026.panel.sending'),
      e.egressAllowed, e.egressAllowedBy, e.egressBlockedBy
    ),
    describeHalf(
      'accept', t('hackweek2026.panel.accepting'),
      e.ingressAllowed, e.ingressAllowedBy, e.ingressBlockedBy
    ),
  ];
}

const nsOptions = computed(() => namespaces.value.map((n) => n.name));

// Findings list examples, not inventories. The detail panel has the full story.
const REF_LIMIT = 3;

const shownRefs = (f: { refs: string[] }) => f.refs.slice(0, REF_LIMIT);
const extraRefs = (f: { refs: string[] }) => Math.max(0, f.refs.length - REF_LIMIT);
</script>

<template>
  <Loading v-if="loading" />

  <div
    v-else-if="!canRead"
    class="hw-empty"
  >
    {{ t('hackweek2026.empty.noPermission') }}
  </div>

  <div
    v-else
    class="hw-root"
  >
    <header class="hw-header">
      <h1>{{ t('hackweek2026.title') }}</h1>
      <div class="hw-controls">
        <LabeledSelect
          v-model:value="namespace"
          class="hw-ns"
          :options="nsOptions"
          :label="t('hackweek2026.header.namespace')"
          :clearable="false"
        />
        <label class="hw-toggle">
          <input
            v-model="showBlocked"
            type="checkbox"
          >
          {{ t('hackweek2026.header.showBlocked') }}
        </label>
      </div>
    </header>

    <p class="hw-intro">
      {{ t('hackweek2026.intro') }}
    </p>

    <p class="hw-sub">
      {{ t('hackweek2026.header.summary', { count: graph.nodes.length, policies: graph.policyCount }) }}
    </p>

    <div class="hw-body">
      <!-- Column 1: findings, then the graph -->
      <div class="hw-main">
        <section
          v-if="graph.findings.length"
          class="hw-findings"
        >
          <div
            v-for="f in graph.findings"
            :key="f.kind"
            class="hw-finding"
            :class="`is-${ f.kind }`"
          >
            <strong>{{ f.title }}</strong>
            <span>{{ f.detail }}</span>
            <span
              v-if="f.action"
              class="action"
            ><b>{{ t('hackweek2026.panel.whatToDo') }}:</b> {{ f.action }}</span>
            <div
              v-if="f.refs.length"
              class="hw-refs"
            >
              <template v-if="f.refType === 'policy'">
                <router-link
                  v-for="r in shownRefs(f)"
                  :key="r"
                  :to="policyLink(r)"
                  class="rule-link"
                >{{ r }}</router-link>
              </template>
              <template v-else>
                <code
                  v-for="r in shownRefs(f)"
                  :key="r"
                >{{ r }}</code>
              </template>
              <span
                v-if="extraRefs(f)"
                class="more-refs"
              >{{ t('hackweek2026.findings.more', { count: extraRefs(f) }) }}</span>
            </div>
          </div>
        </section>

        <div class="hw-canvas">
          <div
            v-if="!graph.nodes.length"
            class="hw-empty"
          >
            {{ t('hackweek2026.empty.noWorkloads') }}
          </div>

          <div
            v-else
            class="hw-plot"
          >
            <svg
              :viewBox="`0 0 ${ VIEW_W } ${ VIEW_H }`"
              preserveAspectRatio="xMidYMid meet"
              class="hw-svg"
            >
              <defs>
                <marker
                  v-for="m in ['allowed', 'asymmetric', 'blocked']"
                  :id="`arrow-${ m }`"
                  :key="m"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M 0 0 L 10 5 L 0 10 z"
                    :class="`head-${ m }`"
                  />
                </marker>
              </defs>

              <path
                v-for="e in visibleEdges"
                :key="`${ e.from }->${ e.to }`"
                :d="edgePath(e)"
                class="hw-edge"
                :class="edgeClass(e)"
                :marker-end="`url(#arrow-${ stateOf(e) })`"
              />

              <g
                v-for="n in placed"
                :key="n.id"
                class="hw-node"
                :class="{ 'is-selected': n.id === selected, 'is-uncovered': n.uncovered }"
                @click="pick(n.id)"
              >
                <circle
                  :cx="n.x"
                  :cy="n.y"
                  :r="NODE_R"
                />
                <text
                  :x="n.x"
                  :y="n.y + NODE_R + 21"
                  text-anchor="middle"
                >{{ n.name }}</text>
              </g>
            </svg>
          </div>

          <div class="hw-legend">
            <span class="item"><i class="key allowed" />{{ t('hackweek2026.graph.legend.allowed') }}</span>
            <span class="item"><i class="key asymmetric" />{{ t('hackweek2026.graph.legend.asymmetric') }}</span>
            <span class="item"><i class="key blocked" />{{ t('hackweek2026.graph.legend.blocked') }}</span>
            <span class="item"><i class="key covered" />{{ t('hackweek2026.graph.legend.covered') }}</span>
            <span class="item"><i class="key uncovered" />{{ t('hackweek2026.graph.legend.uncovered') }}</span>
          </div>
        </div>
      </div>

      <!-- Column 2: stretches to the full height of column 1. The panel inside is
           absolutely positioned so its content can never push the layout taller. -->
      <div class="hw-side">
        <aside class="hw-panel">
        <div
          v-if="!selectedNode"
          class="hw-empty"
        >
          {{ t('hackweek2026.panel.placeholder') }}
        </div>

        <template v-else>
          <h2>{{ selectedNode.name }}</h2>

          <div class="hw-meta">
            <span
              v-for="(v, k) in selectedNode.labels"
              :key="k"
              class="hw-chip"
            >{{ k }}={{ v }}</span>
          </div>

          <h3>{{ t('hackweek2026.panel.isolation') }}</h3>
          <ul class="hw-plain">
            <li>
              {{ selectedNode.ingressIsolated
                ? t('hackweek2026.panel.ingressRestricted')
                : t('hackweek2026.panel.ingressOpen') }}
            </li>
            <li>
              {{ selectedNode.egressIsolated
                ? t('hackweek2026.panel.egressRestricted')
                : t('hackweek2026.panel.egressOpen') }}
            </li>
          </ul>

          <h3>{{ t('hackweek2026.panel.selectedBy') }}</h3>
          <p v-if="!selectedNode.selectedBy.length">
            {{ t('hackweek2026.panel.selectedByNone') }}
          </p>
          <div
            v-else
            class="hw-meta"
          >
            <router-link
              v-for="p in selectedNode.selectedBy"
              :key="p"
              :to="policyLink(p)"
              class="rule-link"
            >{{ p }}</router-link>
          </div>

          <h3>{{ t('hackweek2026.panel.outbound') }}</h3>
          <ul class="hw-list">
            <li
              v-for="e in outbound"
              :key="e.to"
              :class="edgeClass(e)"
            >
              <div class="head">
                <span class="target">{{ e.to }}</span>
                <span
                  class="pill"
                  :class="`pill-${ stateOf(e) }`"
                >{{ pillLabel(e) }}</span>
                <span
                  v-if="e.ports.length"
                  class="ports"
                >{{ e.ports.join(', ') }}</span>
              </div>
              <div class="halves">
                <div
                  v-for="h in halves(e)"
                  :key="h.key"
                  class="half"
                  :class="h.ok ? 'is-ok' : 'is-bad'"
                >
                  <span class="half-label">{{ h.label }}</span>
                  <template v-if="h.rules.length">
                    <span class="half-prefix">{{ h.prefix }}</span>
                    <router-link
                      v-for="r in h.rules"
                      :key="r"
                      :to="policyLink(r)"
                      class="rule-link"
                    >{{ r }}</router-link>
                  </template>
                  <span
                    v-else
                    class="half-note"
                  >{{ h.note }}</span>
                </div>
              </div>
              <p
                v-if="e.recommendation"
                class="advice"
              >
                <span class="advice-label">{{ t('hackweek2026.panel.whatToDo') }}</span>
                {{ e.recommendation }}
              </p>
            </li>
          </ul>

          <h3>{{ t('hackweek2026.panel.inbound') }}</h3>
          <ul class="hw-list">
            <li
              v-for="e in inbound"
              :key="e.from"
              :class="edgeClass(e)"
            >
              <div class="head">
                <span class="target">{{ e.from }}</span>
                <span
                  class="pill"
                  :class="`pill-${ stateOf(e) }`"
                >{{ pillLabel(e) }}</span>
                <span
                  v-if="e.ports.length"
                  class="ports"
                >{{ e.ports.join(', ') }}</span>
              </div>
              <div class="halves">
                <div
                  v-for="h in halves(e)"
                  :key="h.key"
                  class="half"
                  :class="h.ok ? 'is-ok' : 'is-bad'"
                >
                  <span class="half-label">{{ h.label }}</span>
                  <template v-if="h.rules.length">
                    <span class="half-prefix">{{ h.prefix }}</span>
                    <router-link
                      v-for="r in h.rules"
                      :key="r"
                      :to="policyLink(r)"
                      class="rule-link"
                    >{{ r }}</router-link>
                  </template>
                  <span
                    v-else
                    class="half-note"
                  >{{ h.note }}</span>
                </div>
              </div>
              <p
                v-if="e.recommendation"
                class="advice"
              >
                <span class="advice-label">{{ t('hackweek2026.panel.whatToDo') }}</span>
                {{ e.recommendation }}
              </p>
            </li>
          </ul>
        </template>
        </aside>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
// Shared height for both columns' boxes, so selecting a node never reflows the page.
$board-height: 520px;

// Shell's --warning is #FFE47A, a pale banner fill that is unreadable as a 2px
// line, so the problem states use the error red and a neutral grey instead.
$blocked-grey: #6b6b76;

.hw-root { display: flex; flex-direction: column; }

.hw-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;

  h1 { margin: 0; }
}

.hw-controls { display: flex; align-items: center; gap: 16px; }
.hw-ns { min-width: 260px; }
.hw-toggle { display: flex; align-items: center; gap: 6px; margin: 0; white-space: nowrap; }

.hw-intro { max-width: 820px; margin: 4px 0 8px; }
.hw-sub { color: var(--muted); margin: 0 0 16px; }

// Two columns: findings + graph on the left, details on the right. Column 1 sets
// the row height; column 2 stretches to match it and scrolls internally.
.hw-body {
  display: flex;
  gap: 20px;
  align-items: stretch;
}

.hw-main { flex: 1 1 auto; min-width: 0; }

.hw-findings { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }

.hw-finding {
  border: 1px solid var(--border);
  border-left-width: 4px;
  border-radius: 4px;
  padding: 8px 12px;
  background: var(--box-bg);

  strong { display: block; margin-bottom: 6px; }
  span { color: var(--muted); font-size: 13px; }
  .action { display: block; margin-top: 4px; }

  &.is-asymmetric,
  &.is-uncovered { border-left-color: var(--error); }
  &.is-dead-policy { border-left-color: $blocked-grey; }
  &.is-no-default-deny { border-left-color: var(--info); }
}

.hw-refs { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.more-refs { color: var(--muted); font-size: 12px; }

.hw-canvas {
  display: flex;
  flex-direction: column;
  height: $board-height;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--box-bg);
  padding: 8px 8px 0;
}

// Absolute fill keeps the SVG from driving the box height.
.hw-plot { flex: 1 1 auto; min-height: 0; position: relative; }
.hw-svg { position: absolute; inset: 0; width: 100%; height: 100%; }

.hw-edge {
  fill: none;
  stroke-width: 2.5;

  &.edge-allowed { stroke: var(--success); }
  &.edge-asymmetric { stroke: var(--error); stroke-dasharray: 7 4; }
  &.edge-blocked { stroke: $blocked-grey; stroke-dasharray: 2 4; }
}

.head-allowed { fill: var(--success); }
.head-asymmetric { fill: var(--error); }
.head-blocked { fill: $blocked-grey; }

.hw-node {
  cursor: pointer;

  circle {
    fill: var(--body-bg);
    stroke: $blocked-grey;
    stroke-width: 2;
  }

  // Halo keeps the name readable where an edge or arrowhead passes behind it.
  text {
    fill: var(--body-text);
    font-size: 14px;
    stroke: var(--box-bg);
    stroke-width: 4px;
    paint-order: stroke;
  }

  &.is-uncovered circle { stroke: var(--error); stroke-dasharray: 5 3; }
  &.is-selected circle { stroke: var(--primary); stroke-width: 3.5; }
  &:hover circle { stroke: var(--primary); }
}

// Pinned to the bottom of the graph box by margin-top:auto.
.hw-legend {
  margin-top: auto;
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  font-size: 13px;
  color: var(--body-text);
  border-top: 1px solid var(--border);
  padding: 10px 4px;

  .item { display: inline-flex; align-items: center; gap: 8px; }

  .key {
    width: 22px;
    height: 0;
    border-top: 3px solid;
    display: inline-block;

    &.allowed { border-color: var(--success); }
    &.asymmetric { border-color: var(--error); border-top-style: dashed; }
    &.blocked { border-color: $blocked-grey; border-top-style: dotted; }

    // Node states, not edges: shown as rings.
    &.covered {
      width: 14px;
      height: 14px;
      border: 2px solid #6b6b76;
      border-radius: 50%;
    }

    &.uncovered {
      width: 14px;
      height: 14px;
      border: 2px dashed var(--error);
      border-radius: 50%;
    }
  }
}

// The wrapper takes the height; the panel fills it absolutely so its own content
// length never feeds back into the layout.
.hw-side {
  flex: 0 0 500px;
  position: relative;
  min-height: $board-height;
}

.hw-panel {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--box-bg);
  padding: 12px 16px;

  h2 { margin-top: 0; }
  h3 { font-size: 13px; text-transform: uppercase; color: var(--muted); margin: 16px 0 6px; }
}

.hw-meta { display: flex; flex-wrap: wrap; gap: 6px; }

.hw-chip {
  background: var(--default-hover-bg);
  border-radius: 10px;
  padding: 1px 8px;
  font-size: 12px;
}

.hw-plain {
  list-style: none;
  padding: 0;
  margin: 0;

  li {
    padding: 2px 0;

    &::before { content: '— '; color: var(--muted); }
  }
}

.hw-list {
  list-style: none;
  padding: 0;
  margin: 0;

  li {
    border-left: 3px solid var(--border);
    padding: 4px 0 8px 8px;
    margin-bottom: 8px;

    &.edge-allowed { border-left-color: var(--success); }
    &.edge-asymmetric { border-left-color: var(--error); }
    &.edge-blocked { border-left-color: $blocked-grey; }
  }

  .head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .target { font-weight: 600; }
  .ports { color: var(--muted); font-size: 12px; }
}

// Which rule governs which side - the answer to "why does this fail silently?"
.halves {
  margin-top: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.half {
  font-size: 12px;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 5px;

  &::before {
    font-weight: 700;
    width: 10px;
    display: inline-block;
  }

  &.is-ok::before { content: '\2713'; color: var(--success); }
  &.is-bad::before { content: '\2717'; color: var(--error); }
}

.half-label {
  color: var(--muted);
  min-width: 62px;
}

.half-note { color: var(--muted); font-style: italic; }
.half-prefix { color: var(--muted); }

.advice {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.45;
  background: var(--default-hover-bg);
  border-radius: 4px;
  padding: 5px 8px;
}

.advice-label {
  font-weight: 700;
  margin-right: 4px;
}

.rule-link {
  font-family: monospace;
  font-size: 12px;
  text-decoration: underline;
  word-break: break-all;
}

.pill {
  border-radius: 10px;
  padding: 1px 8px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  color: white;

  &.pill-allowed { background: var(--success); }
  &.pill-asymmetric { background: var(--error); }
  &.pill-blocked { background: $blocked-grey; }
}

.hw-empty {
  color: var(--muted);
  padding: 40px 16px;
  text-align: center;
}
</style>
