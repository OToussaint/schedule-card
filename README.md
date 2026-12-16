# Schedule Card 📅

A visual and intuitive Home Assistant Lovelace card to display your
`schedule` entities as a weekly calendar grid.

![Card](https://github.com/OToussaint/schedule-card/raw/main/screenshots/card.png?cachebuster=123)

## Features

-   **Weekly Calendar View**: Display your Home Assistant schedules in a
    clear Google Calendar-like grid
-   **Automatic Time Range**: The visible timeline adapts to your
    configured schedule intervals
-   **Current Time Indicator**: Shows the current time with a live red
    marker
-   **Localized Display**:
    -   Uses Home Assistant language settings
    -   Automatically formats times according to 12h/24h preference
    -   Uses the configured first day of week
-   **Visual Day Highlighting**:
    -   Highlights the current day
    -   Highlights active schedule blocks
-   **Responsive Design**: Works on desktop and mobile dashboards
-   **Native HA Styling**:
    -   Uses Home Assistant theme variables
    -   Supports dark/light themes
-   **Visual Editor Support**: Configure the card directly from the
    Lovelace UI
-   **Inline Schedule Editing**: Edit, add, move between days, and delete
    intervals directly from the card for UI-created Home Assistant Schedule helpers
-   **Native Persistence**: Saves changes through Home Assistant's built-in
    `schedule/update` WebSocket collection API; no companion integration required

## Installation

### Using HACS (Recommended) ⭐

[![Open your Home Assistant instance and open a repository inside the Home Assistant Community Store.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=OToussaint&repository=schedule-card&category=plugin)


1.  Open **HACS** in Home Assistant
2.  Go to **Frontend**
3.  Search for **"Schedule Card"**
4.  Click **Install**
5.  Reload your browser

### Manual Installation

1. Copy the entire `dist` folder content to your Home Assistant config folder:
   ```
   .homeassistant/www/schedule-card/
   ├── schedule-card.js
   └── translations/
       ├── en.json
       ├── fr.json
       └── ...
   ```
   
2.  Add the resource in your Lovelace dashboard:

``` yaml
resources:
  - url: /local/schedule-card/schedule-card.js
    type: module
```

3.  Refresh Home Assistant

## Adding to Your Dashboard

In Lovelace edit mode, search for:

**Schedule Card**

or add manually:

``` yaml
type: custom:schedule-card
entity: schedule.my_schedule
```

## Configuration

**entity**: <span style="color: #8792a2; text-transform: lowercase;">string</span> <span style="color: #e56f4a; text-transform: uppercase; font-size: 12px;">Required</span>  
A Home Assistant `schedule` entity

**title**: <span style="color: #8792a2; text-transform: lowercase;">string (Optional)</span>  
Display a custom card title
   
**show_current_time**: <span style="color: #8792a2; text-transform: lowercase;">boolean (Optional, default: true)</span>  
Set to `false` to **hide** the live current time indicator (red line with dot).

**state_color**: <span style="color: #8792a2; text-transform: lowercase;">boolean (Optional, default: true)</span>  
Set to `false` to **disable** block coloring when entity is active.

**row_header**: <span style="color: #8792a2; text-transform: lowercase;">string (Optional, default: top)</span>  
Choose how hour labels are positioned in the left column. Possible values:
 - `top` the hour label is aligned with the dashed grid line.
 - `middle` the hour label is centered between two dashed grid lines (middle of the cell). When `middle` is selected, the first and last visible hours are also shown.

**start_time**: <span style="color: #8792a2; text-transform: lowercase;">integer (Optional)</span>  
Override the automatically computed start hour for the visible timeline. Accepts an integer between `0` and `23`. Leave empty to let the card automatically determine the start hour based on your schedules.

**end_time**: <span style="color: #8792a2; text-transform: lowercase;">integer (Optional)</span>  
Override the automatically computed end hour of the visible timeline. Accepts an integer between `1` and `24`. Leave empty to let the card determine it from your schedules.

**show_header_button**: <span style="color: #8792a2; text-transform: lowercase;">boolean (Optional, default: true)</span>  
Set to `false` to hide the "Add interval" button in the card header. Only shown for editable (UI-created) schedules.

**show_day_add_buttons**: <span style="color: #8792a2; text-transform: lowercase;">boolean (Optional, default: true)</span>  
Set to `false` to hide the small `+` buttons in each day header. Only shown for editable (UI-created) schedules.

## Display behaviour

-   **Clock format** follows your Home Assistant profile (12 h / 24 h / language / system).
-   **First day of the week** follows your profile; with "language" it uses the language's convention.
-   **"Now"** (current-time line, highlighted day and active block) uses the Home Assistant time zone, which is the one the schedule runs in, not the browser's.
-   The card re-reads the schedule when its entity changes and when the tab becomes visible again, so edits made elsewhere show up. Saving always re-reads the stored schedule first and edits only the interval you opened, so changes made elsewhere are not overwritten.

## Examples

### Basic setup

``` yaml
type: custom:schedule-card
entity: schedule.house_routine
```

### Options examples

Define a title:

``` yaml
type: custom:schedule-card
entity: schedule.work_schedule
title: Weekly Planning
```

Display header in the middle of the cell:

``` yaml
type: custom:schedule-card
entity: schedule.house_routine
row_header: middle
```

Disable the current time indicator:

``` yaml
type: custom:schedule-card
entity: schedule.house_routine
show_current_time: false
```

Disable the active-block highlighting:

``` yaml
type: custom:schedule-card
entity: schedule.house_routine
state_color: false
```

Define start time:

``` yaml
type: custom:schedule-card
entity: schedule.house_routine
start_time: 7
```

## Editing schedules

For UI-created Schedule helpers, click an existing time block to edit it, or
use the `+` button in a day header to add an interval. The editor supports
changing the day, start/end times, optional per-block additional data (JSON,
hidden until "Edit additional data" is ticked; intervals that already have data
open with it shown) and removing intervals. Changes are validated for valid time ranges and overlaps,
then saved through Home Assistant's native Schedule storage collection API.

YAML-defined schedules are read-only in Home Assistant and are not exposed by
the storage collection API. For those entities, clicking a block continues to
open the normal entity more-info dialog and the add buttons are hidden. Saving
requires a Home Assistant administrator account because Home Assistant restricts
Schedule collection updates to administrators.

## Supported Entities

This card supports Home Assistant schedule entities. Inline editing is available
only for UI-created Schedule helpers.

## Troubleshooting

### Card says "Entity not found"

-   Check that the entity ID exists
-   Verify the entity domain is `schedule`
-   Check Developer Tools → States

### Card shows "Failed to parse service response"

-   Make sure your Home Assistant version supports schedule service
    responses
-   Reload Home Assistant

### No visual editor appears

-   Ensure the latest JavaScript resource is loaded
-   Clear browser cache
-   Restart Home Assistant frontend

## Tips & Tricks

-   Use multiple cards for different schedules
-   Combine with automations based on the same schedule entity
-   Use dashboard sections to create clean weekly planning views
-   Let the visual editor generate your YAML automatically

## Customization / Theming

Users can override the card CSS variables (colors, sizes) using `card_mod`.

Common CSS variables you can target:

- `--time-indicator-color` — color of the current time line and dot
- `--grid-line-color` — color of the dashed grid lines
- `--grid-border-color` — border color around the grid
- `--event-color` — background color for event blocks
- `--current-event-color` — background color for active/current events
- `--highlight-bg` — background for the current day column
- `--highlight-header-bg` — background for the day header of the current day
- `--time-column-width` — width of the left time column

Example `card_mod` usage:

```yaml
type: custom:schedule-card
entity: schedule.house_routine
card_mod:
    style: |
        ha-card {
            --time-indicator-color: #1e88e5;
            --grid-line-color: rgba(30,136,229,0.06);
            --event-color: #4caf50;
            --current-event-color: #ff5722;
        }
```

## Support

If you encounter issues:

1.  Check browser console (F12)
2.  Verify your schedule entity works correctly
3.  Reload frontend resources
4.  Open an issue with:
    -   Home Assistant version
    -   Browser information
    -   Console errors
    -   Card configuration

## Development

`dist/schedule-card.js` is the card's source file: edit it directly. It imports Lit from
`dist/lit.js`, a single-file build of `lit-element` 2.4.0 that is committed to the repository,
so the card does not depend on a CDN at runtime. You only need to rebuild `lit.js` to upgrade Lit:

``` sh
mkdir /tmp/lit && cd /tmp/lit && npm init -y && npm i lit-element@2.4.0 esbuild
echo 'export { LitElement, html, css } from "lit-element";' > entry.js
npx esbuild entry.js --bundle --format=esm --target=es2020 --minify --legal-comments=inline \
  --outfile=lit.js
```

Translations live in `dist/translations/<lang>.json` and are loaded at runtime next to the
script. When you add a key, add it to every language file and to `strings.json`.
