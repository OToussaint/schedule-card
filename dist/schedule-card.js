import { LitElement, html, css } from "./lit.js";

/**
 * Translations live next to this file: <dir>/translations/<lang>.json.
 * import.meta.url is the URL this module was loaded from, so this works for
 * the Marketplace/HACS (/local/community/schedule-card/, /hacsfiles/...),
 * /local/ installs and any other prefix.
 *
 * Home Assistant caches files under /local/ for a long time and busts the
 * cache with a "?v=..." suffix on the card's own URL. Relative URLs drop that
 * suffix, so it is copied onto the translation requests, otherwise an updated
 * card could keep showing translations from the previous version.
 */
function getTranslationsBase() {
  try {
    const self = new URL(import.meta.url);
    return { dir: new URL("./translations/", self).href, query: self.search };
  } catch (err) {
    return { dir: "/hacsfiles/schedule-card/translations/", query: "" };
  }
}

// One request per language for the whole page, however many cards and editors.
const translationCache = new Map();

async function fetchTranslations(code) {
  try {
    const { dir, query } = getTranslationsBase();
    const response = await fetch(`${dir}${code}.json${query}`);
    if (response.ok) {
      const data = await response.json();
      return data.schedule_card || {};
    }
  } catch (err) {
    // fall through to English
  }
  // Language not available: share the (cached) English request.
  return code === "en" ? {} : loadTranslations("en");
}

function loadTranslations(lang) {
  // 'pt-BR' / 'pt_BR' -> 'pt'
  const code = String(lang || "en").split(/[-_]/)[0].toLowerCase();
  if (!translationCache.has(code)) {
    const request = fetchTranslations(code).then(result => {
      // Don't cache a total failure, so a later card can try again.
      if (!Object.keys(result).length) translationCache.delete(code);
      return result;
    });
    translationCache.set(code, request);
  }
  return translationCache.get(code);
}

// Storage/API day order (Monday first), as used by schedule/update.
const DAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
// Index order of Date#getDay() / Intl week info (Sunday first).
const WEEKDAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
// Only used when the browser's Intl has no week info (older Firefox): regions
// whose week starts on Saturday / Sunday (CLDR). Everything else starts Monday.
const SATURDAY_FIRST_REGIONS = new Set(["AE", "AF", "BH", "DJ", "DZ", "EG", "IQ", "IR", "JO", "KW", "LY", "OM", "QA", "SD", "SY"]);
const SUNDAY_FIRST_REGIONS = new Set(["AG", "AS", "BD", "BR", "BS", "BT", "BW", "BZ", "CA", "CO", "DM", "DO", "ET", "GT", "GU", "HK", "HN", "ID", "IL", "IN", "JM", "JP", "KE", "KH", "KR", "LA", "MH", "MM", "MO", "MT", "MX", "MZ", "NI", "NP", "PA", "PE", "PH", "PK", "PR", "PT", "PY", "SA", "SG", "SV", "TH", "TT", "TW", "UM", "US", "VE", "VI", "WS", "YE", "ZA", "ZW"]);

class ScheduleCard extends LitElement {
  static get properties() {
    return {
      hass: {},
      config: {},
      _scheduleData: { type: Object },
      _error: { type: String },
      _currentTime: { type: Object },
      _editor: { type: Object },
      _storageRecord: { type: Object },
      _isEditable: { type: Boolean },
      _saving: { type: Boolean },
      _editError: { type: String },
      _confirmDelete: { type: Boolean }
    };
  }

  static getConfigElement() {
    return document.createElement("schedule-card-editor");
  }

  // Used by the card picker: pre-select the first schedule entity so the
  // preview renders instead of failing with "You must define an entity".
  static getStubConfig(hass) {
    const entity = Object.keys(hass?.states || {}).find(id => id.startsWith("schedule.")) || "";
    return { entity };
  }

  getCardSize() {
    return 6;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  constructor() {
    super();
    this._scheduleData = null;
    this._error = null;
    this._lastEntity = null;
    this._stateStamp = null;       // last_updated of the entity, to notice external changes
    this._fetchSeq = 0;            // discards results of superseded (entity-change) fetches
    this._fetching = false;
    this._refreshQueued = false;   // a background refresh was requested while one was running
    this._refreshPending = false;  // ...or while the user was editing
    this._refreshTimer = null;
    this._retryTimer = null;
    this._retryCount = 0;
    this._lastFetchAt = 0;
    this._recordResolved = false;  // storage record lookup done for the current entity
    this._timeFormatterKey = null;
    this._timeFormatter_ = null;
    this._hourFormatterKey = null;
    this._hourFormatter_ = null;
    this._didInitialScroll = false;
    this._lastRange = null;
    this._openerEl = null;
    this._currentTime = new Date();
    this._timer = null;
    this._editor = null;
    this._storageRecord = null;
    this._isEditable = false;
    this._saving = false;
    this._editError = null;
    this._confirmDelete = false;
    this._translations = {};
    this._translationLanguage = null;
  }

  _localize(key, fallback = '') {
    return this._translations?.[key] || fallback || key;
  }

  _formatDayName(dayKey) {
    const date = new Date(2026, 2, 1 + WEEKDAY_KEYS.indexOf(dayKey));
    return new Intl.DateTimeFormat(this.hass?.language || 'en', { weekday: 'long' }).format(date);
  }

  setConfig(config) {
    if (!config || !config.entity) {
      throw new Error("You must define an entity");
    }
    if (typeof config.entity !== "string" || !config.entity.startsWith("schedule.")) {
      throw new Error("The entity must be a schedule entity (schedule.<name>)");
    }
    // Never keep a reference to the caller's object.
    this.config = { ...config };
  }

  // Only re-render when something this card shows has changed. Home Assistant
  // hands every card a new `hass` object on every state change in the system.
  shouldUpdate(changedProperties) {
    if (!changedProperties.has("hass") || changedProperties.size > 1) return true;
    const previous = changedProperties.get("hass");
    const hass = this.hass;
    if (!previous || !hass || !this.config) return true;
    const id = this.config.entity;
    return (
      previous.states?.[id] !== hass.states?.[id] ||
      previous.language !== hass.language ||
      previous.locale !== hass.locale ||
      previous.config?.time_zone !== hass.config?.time_zone ||
      previous.user?.is_admin !== hass.user?.is_admin
    );
  }

  connectedCallback() {
    super.connectedCallback();
    // Keep the "now" line and the active-block highlight reasonably fresh.
    this._currentTime = new Date();
    this._timer = setInterval(() => {
      this._currentTime = new Date();
    }, 60000);

    // Pick up edits made elsewhere (HA UI, another dashboard) when the tab
    // becomes visible again or the card is re-attached after a view change -
    // but not if we just fetched.
    this._onVisibility = () => {
      if (document.visibilityState === "visible") this._requestRefresh(0, { minAge: 5000 });
    };
    document.addEventListener("visibilitychange", this._onVisibility);
    if (this._scheduleData) this._requestRefresh(0, { minAge: 5000 });
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    clearTimeout(this._refreshTimer);
    clearTimeout(this._retryTimer);
    this._timer = this._refreshTimer = this._retryTimer = null;
    if (this._onVisibility) {
      document.removeEventListener("visibilitychange", this._onVisibility);
      this._onVisibility = null;
    }
    super.disconnectedCallback();
  }

  updated(changedProperties) {
    super.updated(changedProperties);

    const language = this.hass?.language || navigator.language || 'en';
    if (language !== this._translationLanguage) {
      this._translationLanguage = language;
      loadTranslations(language).then(translations => {
        // Ignore an older request if HA's language changed while it was loading.
        if (this._translationLanguage === language) {
          this._translations = translations;
          this.requestUpdate();
        }
      });
    }

    if (this.hass && this.config && (changedProperties.has("hass") || changedProperties.has("config"))) {
      const currentEntity = this.config.entity;
      const stamp = this.hass.states[currentEntity]?.last_updated ?? null;
      if (currentEntity !== this._lastEntity) {
        if (this._lastEntity !== null) {
          // Switched to another schedule: don't keep showing the old one.
          this._scheduleData = null;
          this._error = null;
          this._didInitialScroll = false;
        }
        this._lastEntity = currentEntity;
        this._stateStamp = stamp;
        this._recordResolved = false;
        this._retryCount = 0;
        clearTimeout(this._retryTimer);
        this._fetchScheduleData();
      } else if (stamp !== this._stateStamp) {
        // The entity changed state or attributes (interval start/end, next_event,
        // entity reload after an edit...): re-read the schedule quietly. This is a
        // heuristic - an edit that changes neither is caught by the visibility
        // refresh and, for saves, by the re-read done right before writing.
        this._stateStamp = stamp;
        this._requestRefresh(500);
      }
    }

    const dialog = this.shadowRoot?.querySelector("dialog.interval-editor");
    if (dialog && !dialog.open && typeof dialog.showModal === "function") dialog.showModal();

    if (this._scheduleData && !this._didInitialScroll) this._scrollToRelevantTime();
  }

  // When the grid is taller than its viewport, open it at the current time
  // (one hour of context above) instead of always at the top.
  _scrollToRelevantTime() {
    const scroller = this.shadowRoot?.querySelector(".grid-scroll.scrollable");
    const canvas = this.shadowRoot?.querySelector(".grid-canvas");
    const range = this._lastRange;
    if (!scroller || !canvas || !range || !canvas.offsetHeight) return;
    this._didInitialScroll = true;
    const { hours } = this._getNow();
    if (hours >= range.start && hours < range.end) {
      const rowHeight = canvas.offsetHeight / (range.end - range.start);
      scroller.scrollTop = Math.max(0, (hours - range.start - 1) * rowHeight);
    }
  }

  // Debounced background refresh. Bursts of state changes become one fetch.
  _requestRefresh(delay = 0, { minAge = 0 } = {}) {
    if (minAge && Date.now() - this._lastFetchAt < minAge) return;
    clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(() => this._refreshSchedule(), delay);
  }

  // Quiet refresh. Never replaces a working card with an error and never runs
  // while the user is in the middle of editing or saving (it is deferred).
  _refreshSchedule() {
    if (!this.hass || !this.config?.entity) return;
    if (this._saving || this._editor) {
      this._refreshPending = true;
      return;
    }
    // A request is already running: ask for one more run afterwards rather
    // than restarting it (restarting on every update could starve the load).
    if (this._fetching) {
      this._refreshQueued = true;
      return;
    }
    this._fetchScheduleData({ silent: Boolean(this._scheduleData) && !this._error });
  }

  _flushPendingRefresh() {
    if (this._refreshPending) {
      this._refreshPending = false;
      this._requestRefresh(0);
    }
  }

  _retryNow() {
    clearTimeout(this._retryTimer);
    this._retryCount = 0;
    this._error = null;
    this._fetchScheduleData();
  }

  // A failed first load (e.g. Home Assistant still starting) retries by itself
  // with growing delays instead of staying broken until the page is reloaded.
  _scheduleRetry() {
    if (this._retryCount >= 6 || !this.isConnected) return;
    const delay = Math.min(60000, 3000 * 2 ** this._retryCount);
    this._retryCount += 1;
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => {
      if (this.isConnected && this._error) {
        this._error = null;
        this._fetchScheduleData();
      }
    }, delay);
  }

  async _fetchScheduleData({ silent = false } = {}) {
    if (!this.hass || !this.config?.entity) return;
    // Coalesce: while a request is running, a background refresh just asks for
    // one more run afterwards instead of starting (and discarding) another.
    if (silent && this._fetching) {
      this._refreshQueued = true;
      return;
    }

    const seq = ++this._fetchSeq;
    this._fetching = true;
    const entity = this.config.entity;
    // In silent mode a failure keeps the data already on screen.
    const fail = (message, err, retry = false) => {
      if (silent) {
        console.warn("Schedule Card: background refresh failed:", err || message);
      } else {
        this._error = message;
        if (err) console.error("Schedule Card Error:", err);
        if (retry) this._scheduleRetry();
      }
    };

    try {
      const response = await this.hass.callWS({
        type: "call_service",
        domain: "schedule",
        service: "get_schedule",
        target: {
          entity_id: entity
        },
        return_response: true
      });
      // Another entity was selected meanwhile.
      if (seq !== this._fetchSeq) return;

      if (response && response.response) {
        const entityData = response.response[entity];
        if (entityData) {
          this._scheduleData = entityData;
          this._error = null;
          this._lastFetchAt = Date.now();
          this._retryCount = 0;
          if (!silent || !this._recordResolved) await this._resolveStorageRecord();
        } else {
          fail(this._localize("error_no_data", "No schedule data returned for {entity}")
            .replace("{entity}", entity));
        }
      } else {
        fail(this._localize("error_parse_response", "Failed to parse service response"));
      }
    } catch (err) {
      if (seq !== this._fetchSeq) return;
      fail(this._localize("error_fetch_schedule", "Error fetching schedule: {error}")
        .replace("{error}", err.message || String(err)), err, true);
    } finally {
      if (seq === this._fetchSeq) {
        this._fetching = false;
        if (this._refreshQueued) {
          this._refreshQueued = false;
          this._requestRefresh(0);
        }
      }
    }
  }

  _timeToDecimal(timeStr) {
    const [hours, minutes] = timeStr.split(":").map(Number);
    return hours + minutes / 60;
  }

  // One cached formatter that honours HA's "Time format" profile setting:
  //   "12" / "24"  -> forced
  //   "language"   -> the default of HA's language
  //   "system"     -> the default of the browser's locale
  // The 24h case uses hourCycle "h23" rather than hour12:false, because
  // hour12:false makes en-US print midnight as "24:00". Formatting is done on a
  // fixed UTC date so a DST change today can never shift a label.
  _getTimeFormatter() {
    const setting = this.hass?.locale?.time_format;
    const locale = setting === "system" ? undefined : this.hass?.language;
    const key = `${locale}|${setting}`;
    if (this._timeFormatterKey !== key) {
      const options = { hour: "numeric", minute: "2-digit", timeZone: "UTC" };
      if (setting === "12") options.hour12 = true;
      else if (setting === "24") options.hourCycle = "h23";
      this._timeFormatter_ = new Intl.DateTimeFormat(locale, options);
      this._timeFormatterKey = key;
    }
    return this._timeFormatter_;
  }

  _formatClock(hours, minutes = 0) {
    return this._getTimeFormatter().format(new Date(Date.UTC(2000, 0, 15, hours, minutes)));
  }

  // Hour-only formatter for the left column. In 12h locales "7 AM" is shorter
  // than "7:00 AM" and fits the narrow column; 24h locales keep "07:00".
  _getHourFormatter() {
    const setting = this.hass?.locale?.time_format;
    const locale = setting === "system" ? undefined : this.hass?.language;
    const key = `${locale}|${setting}`;
    if (this._hourFormatterKey !== key) {
      const options = { hour: "numeric", timeZone: "UTC" };
      if (setting === "12") options.hour12 = true;
      else if (setting === "24") options.hourCycle = "h23";
      const formatter = new Intl.DateTimeFormat(locale, options);
      this._hourFormatter_ = formatter.resolvedOptions().hour12 ? formatter : null;
      this._hourFormatterKey = key;
    }
    return this._hourFormatter_;
  }

  _formatHour(hour) {
    const hourOnly = this._getHourFormatter();
    if (hourOnly) return hourOnly.format(new Date(Date.UTC(2000, 0, 15, hour, 0)));
    return this._formatClock(hour, 0);
  }

  // Format event times based on the user's settings (e.g. "16:30" -> "4:30 PM")
  _formatEventTime(timeStr) {
    const [hours, minutes] = timeStr.split(":").map(Number);
    return this._formatClock(hours, minutes);
  }

  // The current day and fractional hour in HOME ASSISTANT's time zone, which is
  // the zone the schedule itself is evaluated in - not the browser's.
  _getNow(date = new Date()) {
    const timeZone = this.hass?.config?.time_zone;
    if (timeZone) {
      try {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone, weekday: "long", hour: "numeric", minute: "numeric", hourCycle: "h23",
        }).formatToParts(date);
        const part = type => parts.find(item => item.type === type)?.value;
        const dayKey = part("weekday")?.toLowerCase();
        if (WEEKDAY_KEYS.includes(dayKey)) {
          return { dayKey, hours: (Number(part("hour")) % 24) + Number(part("minute")) / 60 };
        }
      } catch (err) {
        // Unknown time zone: fall through to the browser's clock.
      }
    }
    return { dayKey: WEEKDAY_KEYS[date.getDay()], hours: date.getHours() + date.getMinutes() / 60 };
  }

  // HA's "First weekday" profile setting is either a weekday name or
  // "language", meaning "whatever the language's locale uses".
  _getFirstWeekdayKey() {
    const configured = this.hass?.locale?.first_weekday;
    if (WEEKDAY_KEYS.includes(configured)) return configured;

    try {
      const locale = new Intl.Locale(this.hass?.language || "en");
      const info = typeof locale.getWeekInfo === "function" ? locale.getWeekInfo() : locale.weekInfo;
      if (info?.firstDay) return WEEKDAY_KEYS[info.firstDay % 7]; // Intl: 1 = Monday ... 7 = Sunday
      // No week info in this browser: infer from the language's likely region.
      const region = locale.maximize().region;
      if (SATURDAY_FIRST_REGIONS.has(region)) return "saturday";
      if (SUNDAY_FIRST_REGIONS.has(region)) return "sunday";
    } catch (err) {
      // Invalid language tag: use the default below.
    }
    return "monday";
  }

  _getOrderedDays() {
    // Generate localized day labels dynamically via Intl
    const allDays = WEEKDAY_KEYS.map((key, index) => {
      const date = new Date(2026, 2, 1 + index); // March 1st 2026 = Sunday
      const label = new Intl.DateTimeFormat(this.hass.language, { weekday: "short" })
        .format(date)
        .toLocaleUpperCase(this.hass.language)
        .replace(".", "");
      return { key, label };
    });

    const startIndex = Math.max(0, allDays.findIndex(d => d.key === this._getFirstWeekdayKey()));
    return [
      ...allDays.slice(startIndex),
      ...allDays.slice(0, startIndex)
    ];
  }

  _showMoreInfo() {
    const event = new CustomEvent("hass-more-info", {
      bubbles: true,
      composed: true,
      detail: { entityId: this.config.entity },
    });
    this.dispatchEvent(event);
  }

  // Registry entry of the schedule entity. config/entity_registry/get returns
  // just this entity; the full list (every entity in the system) is only a
  // fallback for cores that don't support it.
  async _getRegistryEntry() {
    try {
      const entry = await this.hass.callWS({
        type: "config/entity_registry/get",
        entity_id: this.config.entity,
      });
      return entry?.entity_entry || entry || null;
    } catch (err) {
      if (err?.code === "not_found") return null; // not in the registry (YAML schedule)
      const registry = await this.hass.callWS({ type: "config/entity_registry/list" });
      return registry.find(entry => entry.entity_id === this.config.entity) || null;
    }
  }

  // Resolve the native Schedule helper's storage ID. For storage-backed
  // schedules the entity unique_id is the collection item ID; YAML schedules
  // are absent from schedule/list and stay read-only. schedule/update is
  // admin-only, so editing is not offered to non-admins.
  async _resolveStorageRecord() {
    this._isEditable = false;
    this._storageRecord = null;
    this._recordResolved = false;
    try {
      const state = this.hass.states[this.config.entity];
      if (!state || this.hass.user?.is_admin !== true) {
        this._recordResolved = true;
        return;
      }

      const [registryEntry, schedules] = await Promise.all([
        this._getRegistryEntry(),
        this.hass.callWS({ type: "schedule/list" }),
      ]);
      if (!registryEntry || registryEntry.platform !== "schedule") {
        this._recordResolved = true;
        return;
      }

      const record = schedules.find(item => item.id === registryEntry.unique_id);
      if (record) {
        this._storageRecord = record;
        this._isEditable = true;
      }
      this._recordResolved = true;
    } catch (err) {
      // A read-only card is preferable to offering an edit action that cannot save.
      console.warn(
        "Schedule Card: unable to resolve editable helper. Check that the " +
        "Home Assistant user is an administrator and that the entity registry " +
        "and schedule/list WebSocket commands are available.",
        err
      );
      this._isEditable = false;
      this._storageRecord = null;
    }
  }

  _canShowHeaderButton() {
    if (!this._isEditable) return false;
    return this.config?.show_header_button === undefined ? true : Boolean(this.config.show_header_button);
  }

  _canShowDayAddButtons() {
    if (!this._isEditable) return false;
    return this.config?.show_day_add_buttons === undefined ? true : Boolean(this.config.show_day_add_buttons);
  }

  _openIntervalEditor(day, index = null, { genericDaySelection = false } = {}) {
    if (!this._isEditable || !this._storageRecord) {
      this._showMoreInfo();
      return;
    }
    const interval = index === null ? null : (this._scheduleData[day] || [])[index];
    this._editError = null;
    this._confirmDelete = false;
    // Remember what had focus so it can be restored when the dialog closes.
    this._openerEl = this.shadowRoot?.activeElement || null;
    this._editor = {
      day,
      originalDay: day,
      index,
      // Identify the interval by content, not only by position: the stored
      // schedule may have changed (and shifted indexes) by the time we save.
      originalFrom: interval ? interval.from : null,
      originalTo: interval ? interval.to : null,
      genericDaySelection,
      // The JSON field stays hidden unless the interval already has data or the
      // user ticks "Edit additional data".
      showData: Boolean(interval?.data && Object.keys(interval.data).length),
      from: interval ? interval.from.substring(0, 5) : "08:00",
      to: interval ? interval.to.substring(0, 5) : "09:00",
      data: JSON.stringify(interval?.data || {}, null, 2),
    };
  }

  _closeIntervalEditor() {
    if (!this._saving) this._finishEditing();
  }

  _finishEditing() {
    this._editor = null;
    this._editError = null;
    this._confirmDelete = false;
    const opener = this._openerEl;
    this._openerEl = null;
    this.updateComplete.then(() => {
      try {
        if (opener && opener.isConnected) opener.focus();
      } catch (err) {
        // focus restoration is best-effort
      }
    });
    this._flushPendingRefresh();
  }

  _updateEditorField(field, value) {
    if (!this._editor) return;
    this._confirmDelete = false;
    this._editor = { ...this._editor, [field]: value };
  }

  // Remember the previous end time so unticking "End of day" restores it
  // instead of jumping to a fixed 23:00.
  _toggleEndOfDay(checked) {
    const editor = this._editor;
    if (!editor) return;
    if (checked) {
      this._editor = { ...editor, prevTo: editor.to !== "24:00" ? editor.to : editor.prevTo, to: "24:00" };
    } else {
      const fallback = editor.from >= "23:00" ? "23:55" : "23:00";
      const restored = editor.prevTo && editor.prevTo !== "24:00" ? editor.prevTo : fallback;
      this._editor = { ...editor, to: restored };
    }
  }

  _onBlockKeydown(event, day, index) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      this._openIntervalEditor(day, index);
    }
  }

  // Native <dialog>: Escape, focus trap and an inert page behind it come from
  // the browser. Escape/backdrop close it through our state, never while saving.
  _onDialogCancel(event) {
    event.preventDefault();
    this._closeIntervalEditor();
  }

  _onDialogPointerDown(event) {
    this._pointerDownOnBackdrop = event.target === event.currentTarget;
  }

  _onDialogClick(event) {
    // Only a press AND release on the backdrop closes (selecting text and
    // releasing outside the dialog must not).
    if (event.target === event.currentTarget && this._pointerDownOnBackdrop) this._closeIntervalEditor();
    this._pointerDownOnBackdrop = false;
  }

  _normalizeTime(value) {
    if (!value || typeof value !== "string") {
      throw new Error(this._localize("error_invalid_time", "Please select a valid time."));
    }
    const trimmed = value.trim();
    const hhmm = /^([01]?[0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?$/.test(trimmed)
      ? trimmed.substring(0, 5)
      : trimmed;
    if (!/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(hhmm) && hhmm !== "24:00") {
      throw new Error(this._localize("error_time_format", "Use HH:MM (24:00 is allowed only as an end time)."));
    }
    const [hour, minute] = hhmm.split(":").map(Number);
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
  }

  // Read the schedule as it is stored RIGHT NOW. schedule/update replaces the
  // whole week, so building it from this card's cached copy would silently
  // revert anything changed elsewhere since the card last loaded.
  async _fetchFreshRecord() {
    const schedules = await this.hass.callWS({ type: "schedule/list" });
    const record = schedules.find(item => item.id === this._storageRecord.id);
    if (!record) {
      throw new Error(this._localize("error_schedule_missing", "This schedule no longer exists."));
    }
    return record;
  }

  _draftFromRecord(record) {
    const draft = {};
    for (const day of DAY_NAMES) draft[day] = (record[day] || []).map(item => ({ ...item }));
    return draft;
  }

  _findIntervalIndex(intervals, from, to) {
    const key = value => String(value).substring(0, 5);
    return (intervals || []).findIndex(item => key(item.from) === key(from) && key(item.to) === key(to));
  }

  _adoptRecord(record) {
    this._storageRecord = record;
    this._scheduleData = Object.fromEntries(DAY_NAMES.map(day => [day, record[day] || []]));
  }

  // The interval being edited is gone or changed in storage: show the real
  // state on the card and tell the user, instead of guessing.
  _intervalMissing(record) {
    this._adoptRecord(record);
    return new Error(this._localize("error_interval_missing", "This interval no longer exists. Refresh the card and try again."));
  }

  async _writeSchedule(record, draft) {
    const payload = {
      type: "schedule/update",
      schedule_id: record.id,
      name: record.name,
      ...draft,
    };
    if (record.icon) payload.icon = record.icon;
    this._adoptRecord(await this.hass.callWS(payload));
  }

  async _saveInterval() {
    if (!this._editor || !this._storageRecord || this._saving) return;
    this._editError = null;

    const editor = this._editor;
    if (!editor.from || !editor.to) {
      this._editError = this._localize("error_both_times_required", "Please select both a start time and an end time.");
      return;
    }

    this._saving = true;
    try {
      const from = this._normalizeTime(editor.from);
      const to = this._normalizeTime(editor.to);
      if (editor.from === "24:00" || from >= to) {
        throw new Error(this._localize("error_end_after_start", "The end time must be later than the start time."));
      }

      let data = {};
      if (editor.showData && editor.data.trim()) {
        data = JSON.parse(editor.data);
        if (!data || Array.isArray(data) || typeof data !== "object") {
          throw new Error(this._localize("error_data_json_object", "Additional data must be a JSON object."));
        }
        for (const value of Object.values(data)) {
          if (!["string", "number", "boolean"].includes(typeof value)) {
            throw new Error(this._localize("error_data_value_types", "Additional data values must be strings, numbers or booleans."));
          }
        }
      }

      const record = await this._fetchFreshRecord();
      const updatedSchedule = this._draftFromRecord(record);
      const targetIntervals = updatedSchedule[editor.day] || (updatedSchedule[editor.day] = []);
      if (editor.index === null) {
        targetIntervals.push({ from, to, ...(Object.keys(data).length ? { data } : {}) });
      } else {
        const sourceIntervals = updatedSchedule[editor.originalDay];
        const sourceIndex = this._findIntervalIndex(sourceIntervals, editor.originalFrom, editor.originalTo);
        if (sourceIndex < 0) throw this._intervalMissing(record);
        const existing = sourceIntervals[sourceIndex];
        sourceIntervals.splice(sourceIndex, 1);
        const replacement = { ...existing, from, to };
        // With the data editor off, the interval keeps whatever data it had.
        if (editor.showData) {
          if (Object.keys(data).length) replacement.data = data;
          else delete replacement.data;
        }
        targetIntervals.push(replacement);
      }

      // Validate every day, not just the edited day's array. This also
      // catches malformed data already present elsewhere in the draft before
      // sending the complete weekly schedule to Home Assistant.
      for (const day of DAY_NAMES) {
        const intervalsForDay = updatedSchedule[day];
        intervalsForDay.sort((a, b) => a.from.localeCompare(b.from));

        let previousEnd = null;
        for (const item of intervalsForDay) {
          if (item.from >= item.to) {
            throw new Error(this._localize("error_interval_end_after_start", "An interval on {day} must end after it starts.").replace("{day}", this._formatDayName(day)));
          }
          if (previousEnd !== null && previousEnd > item.from) {
            throw new Error(this._localize("error_intervals_overlap", "Intervals on {day} cannot overlap.").replace("{day}", this._formatDayName(day)));
          }
          previousEnd = item.to;
        }
      }

      await this._writeSchedule(record, updatedSchedule);
      this._finishEditing();
    } catch (err) {
      this._editError = err.message || String(err);
    } finally {
      this._saving = false;
    }
  }

  async _deleteInterval() {
    if (!this._editor || this._editor.index === null || this._saving || !this._storageRecord) return;
    // Two-step delete: the first click arms the button, the second confirms.
    if (!this._confirmDelete) {
      this._confirmDelete = true;
      return;
    }
    const { originalDay, originalFrom, originalTo } = this._editor;
    this._saving = true;
    this._editError = null;
    try {
      const record = await this._fetchFreshRecord();
      const updatedSchedule = this._draftFromRecord(record);
      const sourceIndex = this._findIntervalIndex(updatedSchedule[originalDay], originalFrom, originalTo);
      if (sourceIndex < 0) throw this._intervalMissing(record);
      updatedSchedule[originalDay].splice(sourceIndex, 1);
      await this._writeSchedule(record, updatedSchedule);
      this._finishEditing();
    } catch (err) {
      this._editError = err.message || String(err);
    } finally {
      this._saving = false;
    }
  }

_calculateHourRange(days) {
    let minHour = 8;
    let maxHour = 17;
    let hasIntervals = false;

    let absoluteMin = 24;
    let absoluteMax = 0;

    days.forEach(d => {
      const intervals = this._scheduleData[d.key] || [];
      intervals.forEach(interval => {
        if (interval.from && interval.to) {
          hasIntervals = true;
          const startDec = this._timeToDecimal(interval.from);
          const endDec = this._timeToDecimal(interval.to);

          if (startDec < absoluteMin) {
            absoluteMin = startDec;
          }
          if (endDec > absoluteMax) {
            absoluteMax = endDec;
          }
        }
      });
    });

    if (hasIntervals) {
      minHour = Math.floor(absoluteMin);
      maxHour = Math.ceil(absoluteMax);
    }

    // Allow explicit override of the start hour via config.start_time (0-23)
    if (this.config && this.config.start_time !== undefined && this.config.start_time !== null && this.config.start_time !== '') {
      const cfgStart = Number(this.config.start_time);
      if (!Number.isNaN(cfgStart)) {
        minHour = Math.max(0, Math.min(23, Math.floor(cfgStart)));
      }
    }

    // Allow explicit override of the end hour via config.end_time (1-24)
    if (this.config && this.config.end_time !== undefined && this.config.end_time !== null && this.config.end_time !== '') {
      const cfgEnd = Number(this.config.end_time);
      if (!Number.isNaN(cfgEnd)) {
        maxHour = Math.max(1, Math.min(24, Math.ceil(cfgEnd)));
      }
    }

    minHour = Math.max(0, Math.min(23, minHour));
    maxHour = Math.max(minHour + 1, Math.min(24, maxHour));

    return { start: minHour, end: maxHour };
  }

  render() {
    if (!this.hass || !this.config) {
      return html``;
    }

    if (this._error) {
      return html`
        <ha-card class="error-card">
          <div class="error-message">${this._error}</div>
          <button class="retry-button" @click="${() => this._retryNow()}">${this._localize("retry", "Retry")}</button>
        </ha-card>
      `;
    }

    if (!this._scheduleData) {
      return html`
        <ha-card class="loading-card">
          <div class="loading-message">${this._localize("loading", "Loading schedule data...")}</div>
        </ha-card>
      `;
    }

    // Get days ordered based on locale / language settings
    const days = this._getOrderedDays();

    const { start: startHour, end: endHour } = this._calculateHourRange(days);
    this._lastRange = { start: startHour, end: endHour };

    const hours = [];
    for (let h = startHour; h < endHour; h++) {
      hours.push(h);
    }

    const totalHours = hours.length;
    const isScrollable = totalHours > 8;

    // "Now" in Home Assistant's time zone (see _getNow)
    const { dayKey: currentDayKey, hours: currentHourDec } = this._getNow();

    // Calculate current time line position
    const showTimeLineInRange = currentHourDec >= startHour && currentHourDec < endHour;
    const showTimeLineEnabled = this.config && (this.config.show_current_time === undefined ? true : Boolean(this.config.show_current_time));
    const showTimeLine = showTimeLineInRange && showTimeLineEnabled;
    const stateColor = this.config && (this.config.state_color === undefined ? true : Boolean(this.config.state_color));
    const timeLineTopPercent = showTimeLine ? ((currentHourDec - startHour) / (endHour - startHour)) * 100 : 0;
    const headerMode = this.config && this.config.row_header ? this.config.row_header : 'top';

    const showHeaderButton = this._canShowHeaderButton();
    const showDayAddButtons = this._canShowDayAddButtons();

    const scheduleLabel = this._localize("schedule", "Schedule");
    const addIntervalLabel = this._localize("add_interval", "Add interval");
    const editIntervalLabel = this._localize("edit_interval", "Edit schedule interval");
    const showDetailsLabel = this._localize("show_schedule_details", "Show schedule details");
    const addScheduleIntervalLabel = this._localize("add_schedule_interval", "Add schedule interval");
    const dayLabel = this._localize("day", "Day");
    const startLabel = this._localize("start", "Start");
    const endLabel = this._localize("end", "End");
    const endOfDayLabel = this._localize("end_of_day", "End of day (24:00)");
    const additionalDataLabel = this._localize("additional_data_json", "Additional data (JSON)");
    const editAdditionalDataLabel = this._localize("edit_additional_data", "Edit additional data");
    const deleteLabel = this._localize("delete", "Delete");
    const confirmDeleteLabel = this._localize("confirm_delete", "Confirm delete");
    const cancelLabel = this._localize("cancel", "Cancel");
    const saveLabel = this._localize("save", "Save");
    const savingLabel = this._localize("saving", "Saving…");
    const addIntervalForDayLabel = this._localize("add_interval_for_day", "Add interval ({day})");

    return html`
      <ha-card>
        <div class="schedule-container" style="--hour-count: ${totalHours}; --visible-rows: ${Math.min(totalHours, 8)};">
          ${(this.config.title || showHeaderButton) ? html`
            <div class="card-toolbar">
              ${this.config.title ? html`<div class="card-title">${this.config.title}</div>` : html`<div class="card-title">${scheduleLabel}</div>`}
              ${showHeaderButton ? html`
                <button class="toolbar-add-interval" @click="${() => this._openIntervalEditor(currentDayKey, null, { genericDaySelection: true })}">
                  <span aria-hidden="true">+</span> ${addIntervalLabel}
                </button>
              ` : ""}
            </div>
          ` : ""}
          
          <!--
            Header and body live in the SAME scroll container. The header is
            position: sticky, so when a vertical scrollbar appears it narrows
            header and body equally and the day columns always line up.
          -->
          <div class="grid-scroll ${isScrollable ? 'scrollable' : ''}">
          <!-- Grid Days Header Row -->
          <div class="grid-header">
            <div class="time-header-cell"></div>
            ${days.map(d => html`
              <div class="day-header-cell ${d.key === currentDayKey ? 'current-day' : ''}">
                <span>${d.label}</span>
                ${showDayAddButtons ? html`<button class="add-interval" title="${this._localize("add_interval_for_day", "Add interval ({day})").replace("{day}", d.label)}" aria-label="${this._localize("add_interval_for_day_aria", "Add interval on {day}").replace("{day}", d.label)}" @click="${() => this._openIntervalEditor(d.key, null, { genericDaySelection: false })}">+</button>` : ""}
              </div>
            `)}
          </div>

          <!-- Main Grid Structure -->
          <div class="grid-body">
            <div class="grid-canvas">
            
            <!-- Left hours column -->
            <div class="time-column">
              ${headerMode === 'top' ? html`
                ${hours.map((h, index) => {
                  if (index === 0) return html``;
                  return html`
                    <div class="time-cell" style="top: ${(index / totalHours) * 100}%;">
                      <span>${this._formatHour(h)}</span>
                    </div>
                  `;
                })}
              ` : html`
                ${hours.map((h, index) => html`
                  <div class="time-cell" style="top: ${((index + 0.5) / totalHours) * 100}%;">
                    <span>${this._formatHour(h)}</span>
                  </div>
                `)}
              `}
            </div>

            <!-- Content columns for each day -->
            <div class="days-columns-container">
              <!-- Realtime Indicator Line (Google Calendar style) -->
              ${showTimeLine ? html`
                <div class="current-time-line" style="top: ${timeLineTopPercent}%;"></div>
              ` : html``}

              ${days.map(d => {
                const intervals = this._scheduleData[d.key] || [];
                const isCurrent = d.key === currentDayKey;

                return html`
                  <div class="day-column ${isCurrent ? 'current-day-column' : ''}">
                    <!-- Background Grid Rows (using explicit class for last line) -->
                    ${hours.map((_, index) => html`
                      <div class="grid-row-line ${index === hours.length - 1 ? 'last-line' : ''}"></div>
                    `)}

                    <!-- Event Blocks Rendering -->
                    ${intervals.map((interval, intervalIndex) => {
                      const startDec = this._timeToDecimal(interval.from);
                      const endDec = this._timeToDecimal(interval.to);

                      // Filter out events that are completely out of bounds
                      if (startDec >= endHour || endDec <= startHour) return html``;

                      // Limit positions to visible container bounds
                      const visibleStart = Math.max(startDec, startHour);
                      const visibleEnd = Math.min(endDec, endHour);

                      // Calculate absolute coordinates in percentages
                      const top = ((visibleStart - startHour) / (endHour - startHour)) * 100;
                      const height = ((visibleEnd - visibleStart) / (endHour - startHour)) * 100;

                      const fromLabel = this._formatEventTime(interval.from);
                      const toLabel = this._formatEventTime(interval.to);
                      const rangeText = `${fromLabel} – ${toLabel}`;
                      const dataText = Object.entries(interval.data || {})
                        .map(([key, value]) => `${key}: ${value}`)
                        .join(", ");

                      // Check if this specific event block is currently active
                      const isCurrentEvent = isCurrent && currentHourDec >= startDec && currentHourDec < endDec && this.hass.states[this.config.entity]?.state === 'on' && stateColor;
                      const actionLabel = this._isEditable ? editIntervalLabel : showDetailsLabel;

                      return html`
                        <div
                          class="event-block ${isCurrentEvent ? 'current-event' : ''}"
                          style="top: ${top}%; height: ${height}%;"
                          role="button"
                          tabindex="0"
                          aria-label="${[this._formatDayName(d.key), rangeText, dataText].filter(Boolean).join(", ")}"
                          title="${[rangeText, dataText, actionLabel].filter(Boolean).join("\n")}"
                          @click="${() => this._openIntervalEditor(d.key, intervalIndex)}"
                          @keydown="${e => this._onBlockKeydown(e, d.key, intervalIndex)}"
                        >
                          <div class="event-inner">
                            <div class="event-text event-time-full">${fromLabel}&nbsp;-</div>
                            <div class="event-text event-time-full">${toLabel}</div>
                            <div class="event-text event-time-compact">${fromLabel}<span class="compact-end"> – ${toLabel}</span></div>
                            ${dataText ? html`<div class="event-text event-data">${dataText}</div>` : ""}
                          </div>
                        </div>
                      `;

                    })}
                  </div>
                `;
              })}
            </div>

            </div>
          </div>
          </div><!-- /.grid-scroll -->

        </div>
        ${this._editor ? html`
          <dialog class="interval-editor" aria-labelledby="editor-title"
            @cancel="${e => this._onDialogCancel(e)}"
            @pointerdown="${e => this._onDialogPointerDown(e)}"
            @click="${e => this._onDialogClick(e)}">
            <div class="editor-body">
              <h2 id="editor-title">${this._editor.index === null ? (this._editor.genericDaySelection ? addScheduleIntervalLabel : addIntervalForDayLabel.replace("{day}", this._formatDayName(this._editor.day))) : editIntervalLabel}</h2>
              <label>${dayLabel}
                <select @change="${e => this._updateEditorField('day', e.target.value)}">
                  ${days.map(day => html`<option value="${day.key}" ?selected="${day.key === this._editor.day}">${day.label}</option>`) }
                </select>
              </label>
              <div class="time-fields">
                <label>${startLabel}
                  <input type="time" step="300" .value="${this._editor.from === '24:00' ? '23:59' : this._editor.from}" @input="${e => this._updateEditorField('from', e.target.value)}">
                </label>
                <div>
                  <label>${endLabel}
                    ${this._editor.to === '24:00'
                    ? html`<input type="text" readonly value="24:00" aria-label="${endOfDayLabel}">`
                    : html`<input type="time" step="300" .value="${this._editor.to}" @input="${e => this._updateEditorField('to', e.target.value)}">`}
                  </label>
                  <div class="end-of-day-toggle">
                    <input id="eod-checkbox" type="checkbox" .checked="${this._editor.to === '24:00'}" @change="${e => this._toggleEndOfDay(e.target.checked)}">
                    <label for="eod-checkbox">${endOfDayLabel}</label>
                  </div>
                </div>
              </div>
              <div class="end-of-day-toggle data-toggle">
                <input id="data-checkbox" type="checkbox" .checked="${this._editor.showData}" @change="${e => this._updateEditorField('showData', e.target.checked)}">
                <label for="data-checkbox">${editAdditionalDataLabel}</label>
              </div>
              ${this._editor.showData ? html`
                <label>${additionalDataLabel}
                  <textarea rows="4" spellcheck="false" .value="${this._editor.data}" @input="${e => this._updateEditorField('data', e.target.value)}"></textarea>
                </label>
              ` : ""}
              ${this._editError ? html`<div class="edit-error" role="alert">${this._editError}</div>` : ""}
              <div class="editor-actions">
                ${this._editor.index !== null ? html`<button class="delete-button ${this._confirmDelete ? 'confirming' : ''}" ?disabled="${this._saving}" @click="${this._deleteInterval.bind(this)}">${this._confirmDelete ? confirmDeleteLabel : deleteLabel}</button>` : ""}
                <span class="action-spacer"></span>
                <button @click="${this._closeIntervalEditor.bind(this)}" ?disabled="${this._saving}">${cancelLabel}</button>
                <button class="save-button" @click="${this._saveInterval.bind(this)}" ?disabled="${this._saving}">${this._saving ? savingLabel : saveLabel}</button>
              </div>
            </div>
          </dialog>
        ` : ""}
      </ha-card>
    `;
  }

  static get styles() {
    return css`
      :host {
        --grid-border-color: var(--divider-color, #e5e7eb);
        --grid-line-color: var(--secondary-background-color, #f1f5f9);
        --cell-height: 38px;
        --time-column-width: 55px;
        --header-height: 32px;
        --time-indicator-color: var(--error-color, #ea4335); /* Google Red or HA Error */
        
        /* Dynamic theme colors using CSS color-mix */
        --highlight-bg: color-mix(
          in srgb, 
          var(--accent-color, #ff9800) 10%, 
          var(--primary-background-color, var(--card-background-color, #ffffff))
        );

        --highlight-header-bg: color-mix(
          in srgb, 
          var(--accent-color, #ff9800) 20%, 
          var(--primary-background-color, var(--card-background-color, #ffffff))
        );
        
        --event-color: var(--primary-color, #009ac7);

        /* 100% accent-color on the current day */
        --current-event-color: var(--accent-color, #ff9800);
      }

      @media (max-width: 768px) {
        :host {
          --cell-height: 34px;
        }
      }

      @media (max-width: 480px) {
        :host {
          --cell-height: 30px;
        }
      }

      .card-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-bottom: 12px;
      }

      .toolbar-add-interval {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 34px;
        padding: 0 12px;
        border: 0;
        border-radius: 6px;
        cursor: pointer;
        color: var(--text-primary-color, white);
        background: var(--primary-color);
        font: inherit;
        font-size: 0.9em;
        white-space: nowrap;
      }

      .toolbar-add-interval span {
        font-size: 1.2em;
        line-height: 1;
      }

      .card-title {
        font-family: var(--ha-font-family-body, sans-serif);
        font-size: var(--ha-font-size-xl, 24px);
        font-weight: var(--ha-font-weight-normal, 400);
        margin-bottom: 8px;
        color: var(--primary-text-color);
      }

      .error-card {
        padding: 16px;
        color: var(--error-color, #ef4444);
        background-color: var(--card-background-color, #fff);
      }
      .error-message {
        font-family: monospace;
        font-size: 0.9em;
      }
      .retry-button {
        margin-top: 12px;
        min-height: 34px;
        padding: 0 14px;
        border: 0;
        border-radius: 6px;
        cursor: pointer;
        color: var(--text-primary-color, white);
        background: var(--primary-color);
        font: inherit;
        font-size: 0.9em;
      }
      .loading-card {
        padding: 16px;
        color: var(--secondary-text-color, #64748b);
      }
      .loading-message {
        font-family: sans-serif;
        font-size: 0.9em;
      }

      .schedule-container {
        padding: 16px;
        background-color: var(--card-background-color, #ffffff);
        border-radius: var(--ha-card-border-radius, 12px);
        overflow: hidden;
      }

      /* ---- Grid: one scroll container holds the sticky header AND the body ---- */
      .grid-scroll {
        /* Single source of truth for column widths. minmax(0, 1fr) stops
           long content from stretching a track, so header and body can
           never disagree. Declared here (not on :host) so card_mod overrides
           of --time-column-width on ha-card still apply. */
        --grid-columns: var(--time-column-width) repeat(7, minmax(0, 1fr));
        box-sizing: border-box;
        border: 1px solid var(--grid-border-color);
        border-radius: 4px;
        overflow-x: hidden;
        overflow-y: hidden;
        background-color: var(--card-background-color, #ffffff);
        height: calc(var(--header-height) + var(--cell-height) * var(--visible-rows, 8) + 2px);
      }
      .grid-scroll.scrollable {
        overflow-y: auto;
      }

      /* Days Header Setup */
      .grid-header {
        position: sticky;
        top: 0;
        z-index: 5;
        display: grid;
        grid-template-columns: var(--grid-columns);
        box-sizing: border-box;
        height: var(--header-height);
        text-align: center;
        border-bottom: 1px solid var(--grid-border-color);
        background-color: var(--secondary-background-color, #f8fafc);
        font-size: 0.75em;
        font-weight: 700;
        color: var(--secondary-text-color, #475569);
      }
      .time-header-cell {
        border-inline-end: 1px solid var(--grid-border-color);
      }
      .day-header-cell {
        min-width: 0;
        padding: 0;
        border-inline-end: 1px solid var(--grid-border-color);
      }
      .day-header-cell:last-child {
        border-inline-end: none;
      }
      .day-header-cell.current-day {
        background-color: var(--highlight-header-bg);
        color: var(--primary-text-color);
      }

      /* Main Grid Structure */
      .grid-body {
        background-color: var(--card-background-color, #ffffff);
      }

      .grid-canvas {
        display: grid;
        grid-template-columns: var(--grid-columns);
        height: calc(var(--cell-height) * var(--hour-count, 8));
      }

      /* Left hours column styling - using absolute positioning to center on grid lines */
      .time-column {
        position: relative;
        height: 100%;
        border-inline-end: 1px solid var(--grid-border-color);
        background-color: var(--secondary-background-color, #f8fafc);
        overflow: visible;
        z-index: 2;
      }
      .time-cell {
        position: absolute;
        left: 0;
        right: 0;
        transform: translateY(-50%);
        display: flex;
        justify-content: center;
        font-size: 0.75em;
        font-weight: 500;
        color: var(--secondary-text-color, #64748b);
        white-space: nowrap;
        box-sizing: border-box;
        z-index: 3;
      }

      /* Days Columns Grid Container */
      .days-columns-container {
        grid-column: 2 / span 7;
        display: grid;
        grid-template-columns: repeat(7, minmax(0, 1fr));
        position: relative;
        height: 100%;
        overflow: visible;
      }

      /* Columns share same fixed row height */
      .day-column {
        position: relative;
        height: 100%;
        display: flex;
        flex-direction: column;
        border-inline-end: 1px solid var(--grid-border-color);
        box-sizing: border-box;
      }
      .day-column:last-child {
        border-inline-end: none;
      }
      .day-column.current-day-column {
        background-color: var(--highlight-bg);
      }

      /* Grid horizontal row lines - fixed height per hour row */
      .grid-row-line {
        height: var(--cell-height);
        flex: 0 0 var(--cell-height);
        border-bottom: 1px dashed var(--grid-line-color);
        box-sizing: border-box;
      }
      .grid-row-line.last-line {
        border-bottom: none;
      }

      /* Event Block Styling */
      .event-block {
        position: absolute;
        left: 4px;
        right: 4px;
        background-color: var(--event-color);
        color: var(--text-primary-color, #ffffff);
        border-radius: 6px;
        font-size: 0.75em;
        font-weight: 600;
        overflow: hidden;
        cursor: pointer;
        z-index: 1;
        box-sizing: border-box;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
        /* Lets the content adapt to the block's own size (see @container below). */
        container-type: size;
      }
      .event-block:focus-visible {
        outline: 2px solid var(--primary-text-color);
        outline-offset: 1px;
      }
      .event-inner {
        box-sizing: border-box;
        height: 100%;
        padding: 6px 4px;
        display: flex;
        flex-direction: column;
        gap: 1px;
        overflow: hidden;
      }
      .event-time-compact,
      .event-data {
        display: none;
      }
      /* Short blocks (about 30 minutes): one line instead of two */
      @container (max-height: 35px) {
        .event-time-full { display: none; }
        .event-time-compact { display: block; }
        .event-inner { padding: 2px 4px; justify-content: center; }
      }
      /* ...and in narrow blocks only the start time (the tooltip has the range) */
      @container (max-width: 110px) {
        .compact-end { display: none; }
      }
      /* Very short blocks: no text, the tooltip has the details */
      @container (max-height: 15px) {
        .event-inner { display: none; }
      }
      /* Tall blocks have room for the interval's additional data */
      @container (min-height: 64px) {
        .event-data { display: block; font-weight: 400; opacity: 0.9; }
      }

      /* Style specific to the current day column event blocks */
      .current-day-column .event-block.current-event {
        background-color: var(--current-event-color);
      }

      .event-text {
        white-space: nowrap;
        text-overflow: ellipsis;
        overflow: hidden;
      }

      /* Google Calendar-like Current Time Indicator Line */
      .current-time-line {
        position: absolute;
        left: 0;
        right: 0;
        border-top: 2px solid var(--time-indicator-color);
        z-index: 3;
        pointer-events: none; /* Allows click-throughs */
        overflow: visible;
      }
      /* Circle on the far-left edge of the indicator line */
      .current-time-line::before {
        content: "";
        position: absolute;
        inset-inline-start: -3px;
        top: -4px;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background-color: var(--time-indicator-color);
        z-index: 3;
      }

      .day-header-cell { display: flex; align-items: center; justify-content: center; gap: 4px; overflow: hidden; }
      .add-interval { border: 0; border-radius: 50%; width: 20px; height: 20px; padding: 0; line-height: 18px; cursor: pointer; color: var(--primary-text-color); background: var(--secondary-background-color); font-size: 17px; }
      .event-block { cursor: pointer; }
      dialog.interval-editor { box-sizing: border-box; width: min(440px, calc(100vw - 32px)); max-height: 90vh; overflow: auto; padding: 0; border: 0; border-radius: 12px; color: var(--primary-text-color); background: var(--card-background-color, var(--primary-background-color)); box-shadow: var(--ha-dialog-box-shadow, 0 8px 32px rgba(0,0,0,.3)); font-family: var(--ha-font-family-body, sans-serif); }
      dialog.interval-editor::backdrop { background: rgba(0,0,0,.45); }
      .editor-body { padding: 20px; }
      .interval-editor h2 { margin: 0 0 18px; font-size: 20px; }
      .interval-editor label { display: flex; flex-direction: column; gap: 6px; margin: 12px 0; font-size: 14px; }
      .interval-editor input, .interval-editor select, .interval-editor textarea { box-sizing: border-box; width: 100%; min-height: 40px; padding: 8px 10px; border: 1px solid var(--input-idle-line-color, var(--divider-color)); border-radius: 6px; color: var(--primary-text-color); background: var(--primary-background-color); font: inherit; }
      .interval-editor textarea { resize: vertical; font-family: monospace; }
      .time-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      .editor-actions { display: flex; align-items: center; gap: 8px; margin-top: 20px; }
      .editor-actions button { min-height: 38px; padding: 0 14px; border: 0; border-radius: 6px; cursor: pointer; color: var(--primary-text-color); background: var(--secondary-background-color); font: inherit; }
      .editor-actions button.save-button { color: var(--text-primary-color, white); background: var(--primary-color); }
      .editor-actions button.delete-button { color: var(--error-color); }
      .editor-actions button.delete-button.confirming { color: var(--text-primary-color, white); background: var(--error-color); }
      .editor-actions button:disabled { opacity: .5; cursor: default; }
      .action-spacer { flex: 1; }
      .edit-error { padding: 9px; border-radius: 6px; color: var(--error-color); background: var(--error-color, #b00020); background: color-mix(in srgb, var(--error-color) 12%, transparent); font-size: 13px; }

      .end-of-day-toggle { display: flex; flex-direction: row; align-items: center; gap: 6px; margin: 8px 0 0; font-size: 12px; }
      .end-of-day-toggle label { margin: 0; font-size: inherit; flex-direction: row; }
      .end-of-day-toggle input[type="checkbox"] { width: auto; min-height: auto; margin: 0; }
    `;
  }
}

customElements.define("schedule-card", ScheduleCard);

class ScheduleCardEditor extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._translations = {};
    this._language = null;
    this._schema = null;
    this._form = null;
    this._computeLabel = this._computeLabel.bind(this);
  }

  // Load translations for HA's language (falling back to the browser's until
  // hass arrives) and rebuild the form schema once when they are in.
  _ensureTranslations() {
    const language = this._hass?.language || navigator.language || "en";
    if (language === this._language) return;
    this._language = language;
    loadTranslations(language).then(translations => {
      if (this._language !== language) return;
      this._translations = translations;
      this._schema = null;
      this._render();
    });
  }

  set hass(hass) {
    this._hass = hass;
    this._ensureTranslations();
    if (this._form) this._form.hass = hass;
  }

  setConfig(config) {
    this._config = config;
    this._ensureTranslations();
    this._render();
  }

  _localize(key, fallback = "") {
    return this._translations?.[key] || fallback || key;
  }

  _buildSchema() {
    const number = (min, max) => ({ number: { min, max, step: 1 } });
    return [
      { name: "entity", required: true, selector: { entity: { domain: "schedule" } } },
      { name: "title", selector: { text: {} } },
      {
        name: "row_header",
        selector: {
          select: {
            options: [
              { value: "top", label: this._localize("top", "Top") },
              { value: "middle", label: this._localize("middle", "Middle") },
            ],
          },
        },
      },
      { name: "show_current_time", selector: { boolean: {} } },
      { name: "state_color", selector: { boolean: {} } },
      { name: "show_header_button", selector: { boolean: {} } },
      { name: "show_day_add_buttons", selector: { boolean: {} } },
      { name: "start_time", selector: number(0, 23) },
      { name: "end_time", selector: number(1, 24) },
    ];
  }

  // Field labels, from the translation files (English fallbacks).
  _computeLabel(schema) {
    const labels = {
      entity: ["entity", "Entity"],
      title: ["title", "Title"],
      row_header: ["row_header", "Row header position"],
      show_current_time: ["show_current_time", "Show current time"],
      state_color: ["state_color", "Show state color"],
      show_header_button: ["show_header_button", "Show header add button"],
      show_day_add_buttons: ["show_day_add_buttons", 'Show day "+" edit buttons'],
      start_time: ["start_time", "Start hour"],
      end_time: ["end_time", "End hour"],
    }[schema.name];
    return labels ? this._localize(labels[0], labels[1]) : schema.name;
  }

  _render() {
    if (!this._config) return;

    const formData = {
      entity: this._config.entity || "",
      title: this._config.title || "",
      row_header: this._config.row_header || "top",
      start_time: this._config.start_time !== undefined ? this._config.start_time : null,
      end_time: this._config.end_time !== undefined ? this._config.end_time : null,
      show_current_time: this._config.show_current_time === undefined ? true : this._config.show_current_time,
      state_color: this._config.state_color === undefined ? true : this._config.state_color,
      show_header_button: this._config.show_header_button === undefined ? true : this._config.show_header_button,
      show_day_add_buttons: this._config.show_day_add_buttons === undefined ? true : this._config.show_day_add_buttons,
    };

    if (!this._form) {
      this.shadowRoot.innerHTML = `
        <style>
          :host { display: block; padding: 12px; box-sizing: border-box; }
          ha-form { display: block; width: 100%; box-sizing: border-box; }
        </style>
        <ha-form id="form"></ha-form>
      `;
      this._form = this.shadowRoot.getElementById("form");
      this._form.addEventListener("value-changed", ev => this._valueChanged(ev));
      this._form.computeLabel = this._computeLabel;
    }

    // Assigning a new schema re-creates every field (and drops focus while
    // typing), so it is only rebuilt when the translations change.
    if (!this._schema) {
      this._schema = this._buildSchema();
      this._form.schema = this._schema;
    }
    this._form.hass = this._hass;
    this._form.data = formData;
  }

  _valueChanged(ev) {
    const formData = ev.detail.value;

    /* Start from the CURRENT config so keys this form doesn't manage
       (card_mod, grid_options, visibility, ...) survive an edit. Keys the form
       does manage are cleared first and re-added below only when they differ
       from their defaults (cleaner YAML). */
    const config = {
      ...this._config,
      type: this._config.type || "custom:schedule-card",
      entity: formData.entity,
    };
    for (const key of [
      "title", "row_header", "start_time", "end_time", "show_current_time",
      "state_color", "show_header_button", "show_day_add_buttons",
    ]) {
      delete config[key];
    }

    /* Only include title in config if user entered one (cleaner YAML) */
    if (formData.title && formData.title !== '') {
      config.title = formData.title;
    }
    /* Only include row_header if user changed it from default (top) */
    if (formData.row_header && formData.row_header !== 'top') {
      config.row_header = formData.row_header;
    }
    /* Only include start_time if user set it (0-23); clamp to valid range */
    if (formData.start_time !== undefined && formData.start_time !== null && formData.start_time !== '') {
      const parsed = Number(formData.start_time);
      if (!Number.isNaN(parsed)) {
        config.start_time = Math.max(0, Math.min(23, Math.floor(parsed)));
      }
    }
    /* Only include end_time if user set it (1-24); clamp to valid range */
    if (formData.end_time !== undefined && formData.end_time !== null && formData.end_time !== '') {
      const parsed = Number(formData.end_time);
      if (!Number.isNaN(parsed)) {
        config.end_time = Math.max(1, Math.min(24, Math.ceil(parsed)));
      }
    }
    /* Only include show_current_time when user disables it (default is true) */
    if (formData.show_current_time === false) {
      config.show_current_time = false;
    }
    /* Only include state_color when user disables it (default is true) */
    if (formData.state_color === false) {
      config.state_color = false;
    }
    /* Only include show_header_button when user disables it (default is true) */
    if (formData.show_header_button === false) {
      config.show_header_button = false;
    }
    /* Only include show_day_add_buttons when user disables it (default is true) */
    if (formData.show_day_add_buttons === false) {
      config.show_day_add_buttons = false;
    }

    /* Dispatch custom event so Lovelace knows to save new config */
    const event = new CustomEvent(
      "config-changed",
      {
        detail: { config },
        bubbles: true,          // Propagate up DOM tree
        composed: true          // Cross shadow DOM boundary
      }
    );

    this.dispatchEvent(event);
  }
}

customElements.define("schedule-card-editor", ScheduleCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "schedule-card",
  name: "Schedule Card",
  preview: true,
  description: "Visualise Home Assistant schedules in a grid format.",
  documentationURL: "https://github.com/OToussaint/schedule-card",
});

