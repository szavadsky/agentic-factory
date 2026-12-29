# Design

## Mechanics

- [[ctxOnly:LoopCausesRationale]] Over-prescription and mechanical checks on agent output (e.g. which files changed) create loops and no value. A turn is judged by what the agent delivers, the gates and the review; a check on agent output stays only on evidence that it prevents real defects. What we do not want, e.g.: an early build required the architect to name every file and LOC change per task, and parked a task deterministically when its diff did not match.

## Dependencies

- [[DependencyLicensing]] No dependency, front end or back end, may restrict what adopters of this MIT project can do with it. This covers runtime, optional and development dependencies, their transitive dependencies, icons and fonts. Allowed: permissive licenses (such as MIT, ISC, BSD, Apache-2.0, BlueOak), and weak copyleft (LGPL, MPL, EPL) for libraries used unmodified as ordinary packages (such as `elkjs` under its EPL-2.0 option). No GPL, AGPL, SSPL, source-available or proprietary licenses. From open-core products use only the open-source edition: no license key, watermark or paid-tier feature (such as AG Grid Enterprise, SVAR Gantt PRO, MUI X Pro). The one exception is a harness vendor's own SDK pulled in by an optional harness adapter (such as the Claude Agent SDK behind `claude-agent-acp`), installed from the vendor's package and never bundled or redistributed by us. The license is checked when the dependency is added or upgraded across a major version; licenses change between majors (such as PrimeReact, no longer MIT at 11).

## Dashboard

Serves [dashboard.md](intent/dashboard.md) (`[[MinimizeFirstHandCode]]`, `[[PMDashboard]]`, `[[Navigation]]`).

- [[DashboardUIFramework]] The dashboard is built on  established, full UI framework(s) that supplies the design system, theming (light and dark), page layout and ready widgets: tables with filtering, forms, statistic cards, tabs, trees, timelines, dialogs. Bare React with headless primitives and hand-written CSS is too low a level. Pages compose the framework's components; first-hand code is data mapping and composition, and first-hand styling is theme settings and minimal layout. Existing pages move to the framework, which replaces what it covers. The architect picks one, such as:
  - Ant Design with Pro Components (app layout, filterable tables, schema-driven forms) and Ant Design Charts
  - Mantine with its charts and dates packages and Mantine DataTable
  - MUI Material with the community editions of MUI X

  Specialized libraries only fill the framework's gaps, themed to match it, such as: task boards with dnd-kit or Pragmatic drag and drop; movable dashboard tiles with gridstack.js; dependency graphs with React Flow and dagre; milestone timelines with SVAR React Gantt (open-source edition); plan diagrams with Mermaid; transcripts and diffs with react-markdown, Shiki and diff2html.
