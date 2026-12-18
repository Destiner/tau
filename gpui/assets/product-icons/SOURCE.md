The 25 local SVG assets below follow the current Vue product, not the previous GPUI branch. Phosphor-derived paths retain the adjacent [MIT license](LICENSE); the upstream project is [Phosphor Icons](https://github.com/phosphor-icons/core).

- [`UiIcon.vue`](../../../src/components/ui/UiIcon.vue) paths: `archive.svg`, `check.svg`, `chevron-down.svg`, `chevron-right.svg`, `chevron-up.svg`, `cross.svg`, `folder-plus.svg`, `grip.svg`, `menu-note-pencil.svg` (`note-pencil`), `plus.svg`, `queue.svg`, `stop.svg`, `trash.svg` and `triangle.svg`.
- `expand.svg` is the Phosphor-derived diagram expansion asset used by [native diagrams](../../src/diagram.rs), not a path exported by `UiIcon.vue`.
- Native [Settings](../../src/settings/render.rs) uses the up/down chevrons for shortlist ordering; [project/sidebar](../../src/sidebar.rs) and [context menus](../../src/menu.rs) use folder-plus, trash and note-pencil. Asset availability does not establish complete icon coverage of every Vue surface.

`gear.svg` copies the gear group verbatim (path, circle, stroke width and joins) from `src/components/ui/UiIcon.vue` at commit `1d6347e3b9cb0a3fb836bd2ecf76c0ba104d854d`, rather than the older Vue file in this checkout. It is Tau-specific geometry, not a substituted Phosphor glyph.

`checkbox.svg` follows the check mark in [`UiCheckbox.vue`](../../../src/components/ui/UiCheckbox.vue) for the Settings controls.

Tau-specific geometry: `search.svg`, `activity-chevron-down.svg`, `activity-chevron-up.svg`, `search-chevron-down.svg`, `search-chevron-up.svg`, `picker-back.svg` and `selector-chevron.svg`. `project-trust.svg` uses the paths from [`SessionHeader.vue`](../../../src/components/SessionHeader.vue); the shield denotes known untrusted state, not verified safety or an action granting trust.

GPUI Kit 1.0.0 renders these bundled assets without upstream patches or remote resources. Native visual evidence is Linux-only; see [parity evidence](../../PARITY.md) for exercised surfaces. Asset provenance does not establish pixel parity, accessible action semantics or macOS rendering.
