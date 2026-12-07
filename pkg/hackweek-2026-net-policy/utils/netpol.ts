/**
 * NetworkPolicy reachability evaluator.
 *
 * Kubernetes NetworkPolicy is effectively write-only: you apply label selectors and
 * have no way to see what you actually permitted. This module answers the question
 * the API cannot - "what can talk to what, and which policy says so?"
 *
 * The rule that matters most, and the one humans get wrong: traffic A -> B needs
 * BOTH sides to permit it independently. Allowing egress from A while B has no
 * matching ingress rule produces traffic that dies silently, with no error anywhere.
 */

// ---------------------------------------------------------------------------
// Kubernetes shapes (only the fields we read)
// ---------------------------------------------------------------------------

export type LabelSet = Record<string, string>;

export interface LabelSelectorRequirement {
  key: string;
  operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist';
  values?: string[];
}

export interface LabelSelector {
  matchLabels?: LabelSet;
  matchExpressions?: LabelSelectorRequirement[];
}

export interface NetworkPolicyPeer {
  podSelector?: LabelSelector;
  namespaceSelector?: LabelSelector;
  ipBlock?: { cidr: string; except?: string[] };
}

export interface NetworkPolicyPort {
  protocol?: string;
  port?: string | number;
  endPort?: number;
}

export interface NetworkPolicyRule {
  from?: NetworkPolicyPeer[];
  to?: NetworkPolicyPeer[];
  ports?: NetworkPolicyPort[];
}

export interface NetworkPolicy {
  metadata: { name: string; namespace?: string };
  spec: {
    podSelector: LabelSelector;
    policyTypes?: string[];
    ingress?: NetworkPolicyRule[];
    egress?: NetworkPolicyRule[];
  };
}

export interface WorkloadLike {
  metadata: { name: string; namespace?: string };
  spec?: { template?: { metadata?: { labels?: LabelSet } } };
  type?: string;
}

// ---------------------------------------------------------------------------
// Graph model
// ---------------------------------------------------------------------------

export interface GraphNode {
  id: string;
  name: string;
  kind: string;
  labels: LabelSet;
  /** Isolated = at least one policy selects it for that direction. */
  ingressIsolated: boolean;
  egressIsolated: boolean;
  /** Names of policies whose podSelector matches this workload. */
  selectedBy: string[];
}

export type Verdict = 'allowed' | 'blocked-egress' | 'blocked-ingress' | 'blocked-both';

export interface GraphEdge {
  from: string;
  to: string;
  allowed: boolean;
  verdict: Verdict;
  /** Is the sending side permitted, and by which rules (empty = nothing restricts it). */
  egressAllowed: boolean;
  egressAllowedBy: string[];
  /** Rules that locked the sending side down, when it is not permitted. */
  egressBlockedBy: string[];
  /** Is the accepting side permitted, and by which rules (empty = nothing restricts it). */
  ingressAllowed: boolean;
  ingressAllowedBy: string[];
  /** Rules that locked the accepting side down, when it is not permitted. */
  ingressBlockedBy: string[];
  ports: string[];
  reason: string;
  /** What to do about it. Only set for the silent-failure cases. */
  recommendation: string;
  /** True when one direction permits and the other does not - the classic silent failure. */
  asymmetric: boolean;
}

export interface Finding {
  kind: 'uncovered' | 'dead-policy' | 'asymmetric' | 'no-default-deny';
  title: string;
  detail: string;
  refs: string[];
  /** What the refs name, so the UI knows which of them can be linked. */
  refType: 'policy' | 'workload' | 'connection' | 'none';
  /** Concrete next step for someone who is not a Kubernetes expert. */
  action: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  findings: Finding[];
  namespace: string;
  policyCount: number;
}

// ---------------------------------------------------------------------------
// Selector matching
// ---------------------------------------------------------------------------

/**
 * An empty selector ({}) matches everything - that is how "default deny" and
 * "allow from all" are both written, so it has to fall out naturally here.
 */
export function matchesSelector(labels: LabelSet, selector?: LabelSelector): boolean {
  if (!selector) {
    return false;
  }

  for (const [key, value] of Object.entries(selector.matchLabels || {})) {
    if (labels[key] !== value) {
      return false;
    }
  }

  for (const expr of selector.matchExpressions || []) {
    const value = labels[expr.key];
    const present = value !== undefined;
    const listed = (expr.values || []).includes(value);

    switch (expr.operator) {
    case 'In':
      if (!present || !listed) {
        return false;
      }
      break;
    case 'NotIn':
      if (present && listed) {
        return false;
      }
      break;
    case 'Exists':
      if (!present) {
        return false;
      }
      break;
    case 'DoesNotExist':
      if (present) {
        return false;
      }
      break;
    default:
      return false;
    }
  }

  return true;
}

/**
 * Does a rule peer refer to this workload?
 *
 * Within a single namespace: an absent namespaceSelector means "the policy's own
 * namespace", so it matches. An absent podSelector means "every pod in the matched
 * namespaces". ipBlock peers are external and never match a workload.
 */
function peerMatches(peer: NetworkPolicyPeer, target: GraphNode, nsLabels: LabelSet): boolean {
  if (peer.ipBlock) {
    return false;
  }

  const nsOk = peer.namespaceSelector ? matchesSelector(nsLabels, peer.namespaceSelector) : true;
  const podOk = peer.podSelector ? matchesSelector(target.labels, peer.podSelector) : true;

  return nsOk && podOk;
}

/**
 * Kubernetes defaulting: when policyTypes is omitted it is [Ingress], plus Egress
 * only if the policy actually carries egress rules.
 */
function policyTypes(policy: NetworkPolicy): string[] {
  if (policy.spec.policyTypes?.length) {
    return policy.spec.policyTypes;
  }

  const types = ['Ingress'];

  if (policy.spec.egress?.length) {
    types.push('Egress');
  }

  return types;
}

function portLabel(port: NetworkPolicyPort): string {
  const proto = port.protocol || 'TCP';
  const p = port.port === undefined ? 'any' : String(port.port);

  return port.endPort ? `${ proto }/${ p }-${ port.endPort }` : `${ proto }/${ p }`;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function buildNodes(workloads: WorkloadLike[], policies: NetworkPolicy[]): GraphNode[] {
  return workloads.map((w) => {
    const labels = w.spec?.template?.metadata?.labels || {};
    const node: GraphNode = {
      id:              w.metadata.name,
      name:            w.metadata.name,
      kind:            (w.type || 'workload').split('.').pop() || 'workload',
      labels,
      ingressIsolated: false,
      egressIsolated:  false,
      selectedBy:      [],
    };

    for (const policy of policies) {
      if (!matchesSelector(labels, policy.spec.podSelector)) {
        continue;
      }

      const types = policyTypes(policy);

      node.selectedBy.push(policy.metadata.name);
      node.ingressIsolated = node.ingressIsolated || types.includes('Ingress');
      node.egressIsolated = node.egressIsolated || types.includes('Egress');
    }

    return node;
  });
}

interface HalfResult {
  allowed: boolean;
  by: string[];
  /** Policies that made this side default-deny for this direction. */
  isolatedBy: string[];
  ports: string[];
}

/** Evaluate one direction of one pair. */
function evaluateHalf(
  subject: GraphNode,
  peerNode: GraphNode,
  policies: NetworkPolicy[],
  nsLabels: LabelSet,
  direction: 'Ingress' | 'Egress'
): HalfResult {
  const isolated = direction === 'Ingress' ? subject.ingressIsolated : subject.egressIsolated;

  // Not selected by any policy for this direction: Kubernetes allows everything.
  if (!isolated) {
    return {
      allowed: true, by: [], isolatedBy: [], ports: [],
    };
  }

  const by: string[] = [];
  const isolatedBy: string[] = [];
  const ports = new Set<string>();

  for (const policy of policies) {
    if (!matchesSelector(subject.labels, policy.spec.podSelector)) {
      continue;
    }

    if (!policyTypes(policy).includes(direction)) {
      continue;
    }

    // Selects us for this direction, so it is one of the reasons we are locked down.
    isolatedBy.push(policy.metadata.name);

    const rules = (direction === 'Ingress' ? policy.spec.ingress : policy.spec.egress) || [];

    for (const rule of rules) {
      const peers = direction === 'Ingress' ? rule.from : rule.to;

      // An empty / absent peer list means "all destinations" for that rule.
      const matched = !peers || peers.length === 0
        ? true
        : peers.some((p) => peerMatches(p, peerNode, nsLabels));

      if (!matched) {
        continue;
      }

      by.push(policy.metadata.name);
      (rule.ports || []).forEach((p) => ports.add(portLabel(p)));
    }
  }

  return {
    allowed:    by.length > 0,
    by:         [...new Set(by)],
    isolatedBy: [...new Set(isolatedBy)],
    ports:      [...ports],
  };
}

/**
 * Plain-English explanation of one connection, written for someone who does not
 * know what "ingress isolation" means. The vocabulary is deliberately send/accept
 * rather than ingress/egress.
 */
function describe(from: GraphNode, to: GraphNode, egress: HalfResult, ingress: HalfResult): string {
  if (egress.allowed && ingress.allowed) {
    if (!egress.by.length && !ingress.by.length) {
      return `No rule restricts either side, so ${ from.name } can talk to ${ to.name } freely.`;
    }

    const parts: string[] = [];

    if (egress.by.length) {
      parts.push(`${ from.name } is allowed to send by ${ egress.by.join(' and ') }`);
    }
    if (ingress.by.length) {
      parts.push(`${ to.name } is allowed to accept by ${ ingress.by.join(' and ') }`);
    }

    return `${ parts.join(', and ') }.`;
  }

  if (egress.allowed && !ingress.allowed) {
    return `${ from.name } is allowed to send to ${ to.name }, but ${ to.name } is not set up to accept connections from it. Nothing reports an error - the connection just hangs.`;
  }

  if (!egress.allowed && ingress.allowed) {
    return `${ to.name } would accept connections from ${ from.name }, but ${ from.name } is not allowed to send to it. Nothing reports an error - the connection just hangs.`;
  }

  return `Nothing allows ${ from.name } to send to ${ to.name }, and nothing allows ${ to.name } to accept from it.`;
}

/**
 * A one-sided connection is always one of two mistakes: a rule is missing on the
 * quiet side, or the rule on the loud side is stale. Name both, so the reader
 * only has to decide which they meant.
 */
function recommend(from: GraphNode, to: GraphNode, egress: HalfResult, ingress: HalfResult): string {
  if (egress.allowed && !ingress.allowed) {
    const opener = egress.by.join(' and ');

    return `Pick one: if ${ to.name } should receive this, add an ingress rule on ${ to.name } that allows ${ from.name }. If it should not, remove the matching egress rule from ${ opener } so nothing looks permitted when it is not.`;
  }

  if (!egress.allowed && ingress.allowed) {
    const opener = ingress.by.join(' and ');

    return `Pick one: if ${ from.name } should be able to reach ${ to.name }, add an egress rule on ${ from.name } that allows it. If it should not, remove the matching ingress rule from ${ opener } so nothing looks permitted when it is not.`;
  }

  return '';
}

function verdictOf(egress: HalfResult, ingress: HalfResult): Verdict {
  if (egress.allowed && ingress.allowed) {
    return 'allowed';
  }
  if (!egress.allowed && !ingress.allowed) {
    return 'blocked-both';
  }

  return egress.allowed ? 'blocked-ingress' : 'blocked-egress';
}

function buildFindings(nodes: GraphNode[], edges: GraphEdge[], policies: NetworkPolicy[]): Finding[] {
  const findings: Finding[] = [];

  const uncovered = nodes.filter((n) => n.selectedBy.length === 0);

  if (uncovered.length) {
    findings.push({
      kind:   'uncovered',
      title:  `${ uncovered.length } workload${ uncovered.length === 1 ? ' has' : 's have' } no rules at all`,
      detail:  'Nothing restricts them. They can talk to anything, and anything can talk to them.',
      refs:    uncovered.map((n) => n.name),
      refType: 'workload',
      action:  'If these should be restricted, add a rule that covers them. If they are meant to be open, no change is needed.',
    });
  }

  const dead = policies.filter((p) => !nodes.some((n) => matchesSelector(n.labels, p.spec.podSelector)));

  if (dead.length) {
    findings.push({
      kind:   'dead-policy',
      title:  `${ dead.length } rule${ dead.length === 1 ? ' does' : 's do' } nothing`,
      detail:  'These were written for workloads that do not exist here, usually a typo in a label. They look fine and have no effect, and Kubernetes never warns about it.',
      refs:    dead.map((p) => p.metadata.name),
      refType: 'policy',
      action:  'Compare the labels in the rule against the labels on your workloads - it is usually one character out.',
    });
  }

  const asymmetric = edges.filter((e) => e.asymmetric);

  if (asymmetric.length) {
    findings.push({
      kind:   'asymmetric',
      title:  `${ asymmetric.length } connection${ asymmetric.length === 1 ? '' : 's' } will fail silently`,
      detail:  'One side is allowed to send but the other is not set up to accept. Both sides have to agree, so this traffic never arrives - and nothing logs an error when it happens.',
      refs:    asymmetric.map((e) => `${ e.from } to ${ e.to }`),
      refType: 'connection',
      action:  'For each one, decide whether the traffic is wanted. If it is, add the missing rule on the side that refuses it. If it is not, remove the rule that allows the other side.',
    });
  }

  const hasDefaultDeny = policies.some((p) => {
    const sel = p.spec.podSelector || {};
    const empty = !Object.keys(sel.matchLabels || {}).length && !(sel.matchExpressions || []).length;

    return empty && policyTypes(p).includes('Ingress');
  });

  if (!hasDefaultDeny && policies.length) {
    findings.push({
      kind:   'no-default-deny',
      title:  'No catch-all rule',
      detail:  'There is no rule covering every workload, so anything the other rules do not mention stays completely open.',
      refs:    [],
      refType: 'none',
      action:  'Add a rule that selects every workload and allows nothing, then open only the traffic you actually need.',
    });
  }

  return findings;
}

/**
 * Build the reachability graph for one namespace.
 * Pure function - no store, no network, trivially inspectable.
 */
export function evaluate(
  namespace: string,
  workloads: WorkloadLike[],
  policies: NetworkPolicy[],
  nsLabels: LabelSet = {}
): Graph {
  const nodes = buildNodes(workloads, policies);
  const edges: GraphEdge[] = [];

  for (const from of nodes) {
    for (const to of nodes) {
      if (from.id === to.id) {
        continue;
      }

      const egress = evaluateHalf(from, to, policies, nsLabels, 'Egress');
      const ingress = evaluateHalf(to, from, policies, nsLabels, 'Ingress');
      const allowed = egress.allowed && ingress.allowed;

      edges.push({
        from:             from.id,
        to:               to.id,
        allowed,
        verdict:          verdictOf(egress, ingress),
        egressAllowed:    egress.allowed,
        egressAllowedBy:  egress.by,
        egressBlockedBy:  egress.allowed ? [] : egress.isolatedBy,
        ingressAllowed:   ingress.allowed,
        ingressAllowedBy: ingress.by,
        ingressBlockedBy: ingress.allowed ? [] : ingress.isolatedBy,
        ports:            [...new Set([...egress.ports, ...ingress.ports])],
        reason:           describe(from, to, egress, ingress),
        recommendation:   recommend(from, to, egress, ingress),
        asymmetric:       egress.allowed !== ingress.allowed,
      });
    }
  }

  return {
    nodes,
    edges,
    findings:    buildFindings(nodes, edges, policies),
    namespace,
    policyCount: policies.length,
  };
}
