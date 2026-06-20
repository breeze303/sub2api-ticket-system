# Sub2API Ticket System Design System

## 1. Atmosphere & Identity

The ticket system is a compact embedded support desk: practical, quiet, and optimized for repeated review inside a Sub2API iframe. Its signature is a workbench layout with muted panels, dense controls, and clear Chinese operational copy rather than promotional language.

## 2. Color

### Palette

| Role | Token | Light | Dark | Usage |
|------|-------|-------|------|-------|
| Surface/page | `--bg` | `#f5f7fb` | `#0f172a` | Body background and form control fill |
| Surface/panel | `--panel` | `#ffffff` | `#121a2a` | Main panels, buttons, cards |
| Surface/secondary | `--panel-2` | `#f8fafc` | `#182235` | Ticket items, summary cards |
| Surface/muted | `--panel-muted` | mix of `--panel-2` and `--panel` | mix of `--panel-2` and `--bg` | Queue and context rails |
| Text/primary | `--text` | `#172033` | `#e5edf8` | Headings, body, controls |
| Text/secondary | `--muted` | `#64748b` | `#9aa8bc` | Hints, metadata, captions |
| Border/default | `--line` | `#d8e0ec` | `#2a3850` | Panel, card, input borders |
| Border/strong | `--line-strong` | color mix | color mix | Stronger separators when needed |
| Surface/soft hover | `--soft` | `#eef3f9` | `#1f2b3f` | Hover fills and soft emphasis |
| Accent/primary | `--primary` | `#2563eb` | `#60a5fa` | Primary buttons, focus, active markers |
| Accent/strong | `--primary-strong` | `#1d4ed8` | `#3b82f6` | Primary hover |
| Status/success | `--green` | `#0f766e` | `#2dd4bf` | Answered/positive state |
| Status/warning | `--amber` | `#b45309` | `#fbbf24` | Open/pending state |
| Status/error | `--red` | `#dc2626` | `#f87171` | Destructive and error state |
| Focus/ring | `--focus-ring` | primary mix | primary mix | Focus shadow |

### Rules

- Use semantic tokens from `:root`; extend the table before adding a new semantic color.
- Accent blue is reserved for controls, focus, selected state, and primary actions.
- Status colors are functional only: open/pending, answered/success, and destructive/error.

## 3. Typography

### Scale

| Level | Size | Weight | Line Height | Tracking | Usage |
|-------|------|--------|-------------|----------|-------|
| H1 | 25px | default bold | 1.2 | 0 | Topbar page title |
| H2 | 18px | default bold | normal | 0 | Panel titles |
| H3 | 17px | default bold | normal | 0 | Empty/detail titles |
| H4/overline | 13px | default bold | normal | 0 | Uppercase section labels |
| Body | 14px | 400-800 by role | 1.35-1.55 | 0 | Ticket rows, forms, messages |
| Body/sm | 13px | 400-750 by role | 1.45 | 0 | Panel hints, labels, pills |
| Caption | 12px | 700-800 by role | 1.5 | 0 | Metadata, badges, pagination |

### Font Stack

- Primary: `Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`.
- Mono: none currently used.

### Rules

- Keep letter spacing at `0`; avoid compressed text in compact panels.
- Chinese copy is concise and action-oriented, for example `新建工单`, `筛选`, `请填写回复内容或上传图片`.
- Body text should not drop below 12px, and form labels should remain at least 13px.

## 4. Spacing & Layout

### Base Unit

All spacing derives from a 4px base.

| Token | Value | Usage |
|-------|-------|-------|
| `--space-1` | 4px | Tight inline gaps |
| `--space-2` | 8px | Compact button groups, status controls |
| `--space-3` | 12px | Queue/context padding, list gaps |
| `--space-4` | 16px | Compact panel padding |
| `--space-5` | 20px | Topbar vertical rhythm |
| `--space-6` | 24px | Larger page rhythm |

### Grid

- Page shell: topbar plus `height: calc(100vh - 86px)` workbench.
- Main board: three columns for queue, conversation, and context rail.
- Admin board: slightly wider queue/context columns and an optional full-width tools strip.
- Mobile behavior: responsive workbench navigation collapses panels into a single-column workflow.

### Rules

- Panels, queues, and conversation regions must keep `min-width: 0` / `min-height: 0` where content can scroll.
- Use `overflow-wrap: anywhere` for user-controlled titles and metadata.
- Preserve the iframe-first layout: no marketing hero, no landing page, no full-screen promotional sections.

## 5. Components

### Panel

- **Structure**: `.panel` wrapper with optional `.panel-header`, then form, list, detail, or rail content.
- **Variants**: `tickets-panel`, `create-panel`, `admin-tools-panel`, summary/context panels.
- **Spacing**: headers use 18px padding; compact sections use `--space-3` or `--space-4`.
- **States**: panels are static containers; internal controls own interaction states.
- **Accessibility**: panel headings label their region when practical.
- **Motion**: none.

### Buttons

- **Structure**: native `button` with `.primary-btn`, `.ghost-btn`, `.status-btn`, `.icon-btn`, or `.zoom-btn`.
- **Variants**: primary filled blue, ghost/status/zoom outlined, icon square 38px, compact min-height 38px.
- **Spacing**: button radii are 8px; padding is 11px 14px for primary and 9px 12px for ghost/status.
- **States**: hover uses `--primary-strong` or `--soft`; disabled sets `cursor: not-allowed` and 0.5 opacity.
- **Accessibility**: icon buttons require `title` and `aria-label`.
- **Motion**: ticket item hover uses 0.16s transform/background/border transitions; buttons do not animate layout.

### Forms

- **Structure**: labels contain visible Chinese label text plus `input`, `select`, or `textarea`.
- **Variants**: `.form`, `.form-grid`, `.filter-bar`, `.filter-actions`.
- **Spacing**: forms use 14px gaps; two-column field groups use 12px gaps.
- **States**: focused controls change border to `--primary` and add a 3px focus ring.
- **Accessibility**: native labels wrap controls; required fields use native validation where present.
- **Motion**: none.

### Ticket Board

- **Structure**: queue rail, conversation region, and context rail inside `.ticket-board`.
- **Variants**: user mode, admin mode, collapsed detail board, hidden context rail.
- **Spacing**: rails use `--space-3`; board columns use minmax constraints.
- **States**: selected ticket item uses primary border, tinted background, and inset primary marker.
- **Accessibility**: major regions have headings or aria labels.
- **Motion**: ticket item hover lifts with `translateY(-1px)`.

### Badges And Summary Cards

- **Structure**: `.badge` for inline state, `.summary-card` for dashboard counts.
- **Variants**: open/answered/closed badges; six-column summary grid with auto-fit in admin tools.
- **Spacing**: badges use 3px 8px pill padding; summary cards use 13px padding.
- **States**: badges are informational and non-interactive.
- **Accessibility**: color must be paired with visible Chinese text.
- **Motion**: none.

## 6. Motion & Interaction

### Timing

| Type | Duration | Easing | Usage |
|------|----------|--------|-------|
| Micro | 0.16s | ease | Ticket-item hover border/background/transform |
| Standard | 0.2s-0.3s | ease-in-out | Reserved for panel or toast changes if needed |

### Rules

- Animate only `transform`, `opacity`, `background`, and `border-color`.
- Every interactive control needs a hover or focus state.
- Do not add decorative motion to the embedded support workflow.

## 7. Depth & Surface

### Strategy

Mixed but restrained: 1px borders define structure, tonal surface shifts separate rails, and a single soft page shadow lifts primary panels.

| Token | Value | Usage |
|-------|-------|-------|
| `--radius-sm` | 8px | Panels, controls, summary cards |
| `--radius-md` | 12px | Ticket item cards |
| `--shadow` | `0 18px 40px rgba(15, 23, 42, 0.08)` | Light primary panel shadow |
| `--shadow` dark | `0 18px 42px rgba(0, 0, 0, 0.28)` | Dark primary panel shadow |

### Rules

- Keep panel and button radius at 8px unless matching existing ticket-item cards.
- Avoid nested visual cards; use rails, borders, and tonal shifts for page structure.
- Do not add decorative gradients, orbs, or image backgrounds to this operations UI.
