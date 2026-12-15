The 21 local SVG assets below follow the current Vue product, not the previous GPUI branch. Phosphor-derived paths retain the adjacent [MIT license](LICENSE); the upstream project is [Phosphor Icons](https://github.com/phosphor-icons/core).

- [`UiIcon.vue`](../../../src/components/ui/UiIcon.vue) paths: `archive.svg`, `check.svg`, `chevron-down.svg`, `chevron-up.svg`, `cross.svg`, `folder-plus.svg`, `menu-note-pencil.svg` (`note-pencil`), `plus.svg`, `queue.svg`, `stop.svg`, `trash.svg` and `triangle.svg`.
- `expand.svg` is the Phosphor-derived diagram expansion asset used by [native diagrams](../../src/diagram.rs), not a path exported by `UiIcon.vue`.
- Native [Settings](../../src/settings/render.rs) uses the up/down chevrons for shortlist ordering; [project/sidebar](../../src/sidebar.rs) and [context menus](../../src/menu.rs) use folder-plus, trash and note-pencil. Asset availability does not establish complete icon coverage of every Vue surface.

Tau-specific geometry: `search.svg`, `activity-chevron-down.svg`, `activity-chevron-up.svg`, `search-chevron-down.svg`, `search-chevron-up.svg`, `picker-back.svg` and `selector-chevron.svg`. `project-trust.svg` uses the paths from [`SessionHeader.vue`](../../../src/components/SessionHeader.vue); the shield denotes known untrusted state, not verified safety or an action granting trust.

GPUI Kit 1.0.0 renders these bundled assets without upstream patches or remote resources. Native visual evidence is Linux-only; see [parity evidence](../../PARITY.md) for exercised surfaces. Asset provenance does not establish pixel parity, accessible action semantics or macOS rendering.
