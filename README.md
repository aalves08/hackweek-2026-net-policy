# Network Reachability

A Rancher UI Extension that shows what your Kubernetes NetworkPolicies **actually** allow.

NetworkPolicy is effectively write-only. You apply label selectors and the API gives you
no way to ask the question you care about: *can this workload talk to that one, and which
rule decided?* This extension answers it.

It pays particular attention to the mistake people make most often. Traffic from A to B
needs **both** sides to permit it independently. If A is allowed to send but B has no
matching ingress rule, the connection simply hangs — nothing logs an error, nothing shows
up as unhealthy. The extension flags every one of those.

## What you get

A **Network Reachability** page inside Cluster Explorer, scoped to one namespace at a time:

- **A reachability graph.** Every Deployment, StatefulSet and DaemonSet in the namespace,
  with an arrow for each direction of each pair. Green means traffic flows, red dashed
  means it fails silently, grey dotted means it is blocked outright. Workloads no rule
  touches are drawn with a dashed red ring.
- **A findings list** above the graph, covering the four things that are usually wrong:
  workloads no rule covers, rules that match nothing (normally a one-character typo in a
  label), connections that will fail silently, and the absence of a catch-all deny rule.
  Each finding says what to do about it in plain language.
- **A detail panel.** Click a workload and you get its labels, whether it is restricted in
  each direction, and every connection in and out — each split into its *sending* and
  *accepting* half so you can see which side refuses and which rule is responsible. Every
  rule name links straight to its NetworkPolicy page in Cluster Explorer.

The wording throughout is deliberately "sending / accepting" rather than "egress /
ingress", so the page is readable by someone who does not already know the vocabulary.

## Requirements

| | |
|---|---|
| Rancher | 2.15.0 or newer |
| UI Extensions | 3.x |
| Node (for development) | 24+ |

The extension registers through the Product Registration API, which is what pins it to
Rancher 2.15+. It needs no Helm chart, operator or CRD of its own.

## Install

Install it like any other Rancher UI Extension: **☰ → Extensions**, add the repository
that hosts this extension's catalog, then install `hackweek-2026-net-policy` from the
Available tab.

The repo ships the standard Rancher extension release workflows
(`build-extension-charts.yml`, `build-extension-catalog.yml`) which build the Helm chart
and publish it to the `gh-pages` branch on release.

## Using it

1. Open a cluster in **Cluster Explorer**.
2. Pick **Network Reachability** in the left nav.
3. Choose a namespace. The page opens on a namespace that has policies, falling back to
   the one with the most workloads, so you land somewhere worth looking at.
4. Read the findings first, then click any workload in the graph for the full breakdown.

**Show blocked connections** hides the grey arrows when the graph gets busy. Connections
that fail silently stay visible either way — those are the point.

The nav entry only appears if the cluster has the NetworkPolicy type, and the page shows
a permissions message instead of an empty graph if your account cannot read it.

## Development

```sh
nvm use            # Node 24
yarn install
API=https://your-rancher-server yarn dev
```

The dev server runs on https://localhost:8005. It serves the working tree, so edits are
live over HMR.

```sh
yarn lint                                 # eslint, --max-warnings 0
yarn test                                 # jest
yarn build-pkg hackweek-2026-net-policy   # production build into dist-pkg/
```

`yarn lint` and `yarn build-pkg` both have to be clean before anything ships. CI runs the
unit tests on every push and pull request, and builds the extension on pull requests.

## How it works

The interesting part is [`utils/netpol.ts`](pkg/hackweek-2026-net-policy/utils/netpol.ts).
`evaluate()` is a pure function — namespace, workloads, policies and namespace labels in,
graph out. No store, no network, no Vue. That makes it cheap to test and easy to reason
about, and it means the page component is only responsible for fetching and drawing.

For every ordered pair of workloads it evaluates the two halves separately:

- **Sending side.** Is the source selected by any policy with `Egress` in its effective
  policy types? If not, Kubernetes allows everything. If it is, does some egress rule on
  one of those policies name the destination?
- **Accepting side.** The same question in reverse, on the destination's ingress rules.

A connection is allowed only when both halves say yes. When exactly one says yes, the edge
is marked asymmetric — the silent-failure case — and the panel names both possible fixes
(add the missing rule, or remove the stale one that makes it look permitted) so you only
have to decide which you meant.

Selector matching implements `matchLabels` and all four `matchExpressions` operators, plus
the Kubernetes defaulting rule that an omitted `policyTypes` means `[Ingress]`, with
`Egress` added only when the policy carries egress rules. An empty selector matching
everything falls out naturally, which is what makes both default-deny and allow-from-all
work without special-casing.

## Known limitations

Worth knowing before you trust the picture:

- **One namespace at a time.** Cross-namespace traffic is not evaluated or drawn. A
  `namespaceSelector` on a peer is checked against the selected namespace's own labels.
- **`ipBlock` peers are ignored.** Rules written against CIDRs concern traffic to and from
  outside the cluster, which has no node on this graph.
- **Deployments, StatefulSets and DaemonSets only.** Bare Pods, Jobs, CronJobs and
  ReplicaSets are not included, and labels are read from the pod template rather than from
  running pods.
- **Ports are shown, not enforced.** The allowed/blocked verdict is per workload pair. The
  ports a rule mentions are displayed alongside it, but a pair is not evaluated
  port-by-port.
- **It reads the API, not the network.** The graph reflects what your NetworkPolicy objects
  say. If the cluster's CNI does not enforce NetworkPolicy, the objects will still look
  effective here.
