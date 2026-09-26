const {
  ItemView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  SecretComponent,
  Setting,
  requestUrl,
  setIcon
} = require("obsidian");

const VIEW_TYPE = "icloud-calendar-view";
const DEFAULT_SETTINGS = {
  appleAccount: "",
  passwordSecret: "",
  serverUrl: "https://caldav.icloud.com/",
  defaultView: "month",
  weekStartsOn: 0,
  refreshMinutes: 15,
  hiddenCalendarIds: []
};

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
  })[char]);
}

function localNameElements(root, name) {
  return Array.from(root.getElementsByTagNameNS("*", name));
}

function firstLocal(root, name) {
  return localNameElements(root, name)[0] || null;
}

function hrefValue(root, propertyName) {
  const property = firstLocal(root, propertyName);
  const href = property && firstLocal(property, "href");
  return href ? href.textContent.trim() : "";
}

function absoluteUrl(href, base) {
  return new URL(href, base).toString();
}

function basicAuth(username, password) {
  return `Basic ${btoa(unescape(encodeURIComponent(`${username}:${password}`)))}`;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDays(date, count) {
  const result = new Date(date);
  result.setDate(result.getDate() + count);
  return result;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfWeek(date, weekStartsOn) {
  const result = startOfDay(date);
  const delta = (result.getDay() - weekStartsOn + 7) % 7;
  result.setDate(result.getDate() - delta);
  return result;
}

function calDavTimestamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function unfoldIcs(text) {
  return text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
}

function unescapeIcs(value) {
  return value
    .replace(/\\[nN]/g, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function parseProperty(line) {
  let colon = -1;
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') quoted = !quoted;
    if (line[index] === ":" && !quoted) { colon = index; break; }
  }
  if (colon < 0) return null;
  const left = line.slice(0, colon).split(";");
  const name = left.shift().toUpperCase();
  const params = {};
  left.forEach((part) => {
    const equals = part.indexOf("=");
    if (equals > 0) params[part.slice(0, equals).toUpperCase()] = part.slice(equals + 1).replace(/^"|"$/g, "");
  });
  return { name, params, value: line.slice(colon + 1) };
}

function zonedDate(parts, timeZone) {
  const guess = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
  if (!timeZone) return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit"
    });
    let timestamp = guess.getTime();
    for (let pass = 0; pass < 2; pass += 1) {
      const values = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map((item) => [item.type, item.value]));
      const represented = Date.UTC(+values.year, +values.month - 1, +values.day, +values.hour % 24, +values.minute, +values.second);
      timestamp += guess.getTime() - represented;
    }
    return new Date(timestamp);
  } catch (_) {
    return guess;
  }
}

function parseIcsDate(property) {
  if (!property || !property.value) return null;
  const value = property.value.trim();
  const allDay = property.params.VALUE === "DATE" || /^\d{8}$/.test(value);
  const match = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?(Z)?$/);
  if (!match) return null;
  const parts = {
    year: +match[1], month: +match[2], day: +match[3],
    hour: +(match[4] || 0), minute: +(match[5] || 0), second: +(match[6] || 0)
  };
  let date;
  if (allDay) date = new Date(parts.year, parts.month - 1, parts.day);
  else if (match[7]) date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
  else date = zonedDate(parts, property.params.TZID);
  return { date, allDay };
}

function parseDuration(value) {
  const match = String(value || "").match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) return 0;
  return (((+match[1] || 0) * 7 + (+match[2] || 0)) * 86400 + (+match[3] || 0) * 3600 + (+match[4] || 0) * 60 + (+match[5] || 0)) * 1000;
}

function parseCalendarData(ics, calendar) {
  const lines = unfoldIcs(ics);
  const events = [];
  let current = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { current = {}; continue; }
    if (line === "END:VEVENT") {
      if (current && current.DTSTART && current.STATUS?.value !== "CANCELLED") {
        const startInfo = parseIcsDate(current.DTSTART);
        const endInfo = parseIcsDate(current.DTEND);
        if (startInfo) {
          const fallbackDuration = startInfo.allDay ? 86400000 : 3600000;
          const end = endInfo?.date || new Date(startInfo.date.getTime() + (parseDuration(current.DURATION?.value) || fallbackDuration));
          events.push({
            uid: current.UID?.value || `${calendar.id}-${startInfo.date.getTime()}-${events.length}`,
            title: unescapeIcs(current.SUMMARY?.value || "Untitled event"),
            location: unescapeIcs(current.LOCATION?.value || ""),
            description: unescapeIcs(current.DESCRIPTION?.value || ""),
            url: unescapeIcs(current.URL?.value || ""),
            start: startInfo.date,
            end,
            allDay: startInfo.allDay,
            calendar
          });
        }
      }
      current = null;
      continue;
    }
    if (!current) continue;
    const property = parseProperty(line);
    if (property && !current[property.name]) current[property.name] = property;
  }
  return events;
}

class CalDavClient {
  constructor(settings, password) {
    this.settings = settings;
    this.baseUrl = settings.serverUrl.endsWith("/") ? settings.serverUrl : `${settings.serverUrl}/`;
    this.headers = {
      Authorization: basicAuth(settings.appleAccount.trim(), password),
      "Content-Type": "application/xml; charset=utf-8"
    };
  }

  async request(url, method, body, depth) {
    const headers = { ...this.headers };
    if (depth !== undefined) headers.Depth = String(depth);
    try {
      return await requestUrl({ url, method, headers, body, throw: false });
    } catch (error) {
      throw new Error(`Could not contact iCloud: ${error.message || error}`);
    }
  }

  parseXml(response, action) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("iCloud rejected the Apple Account or app-specific password.");
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${action} failed with HTTP ${response.status}.`);
    }
    const xml = new DOMParser().parseFromString(response.text, "application/xml");
    if (xml.querySelector("parsererror")) throw new Error(`${action} returned invalid XML.`);
    return xml;
  }

  async discoverCalendars() {
    const principalBody = `<?xml version="1.0" encoding="UTF-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`;
    const principalResponse = await this.request(this.baseUrl, "PROPFIND", principalBody, 0);
    const principalXml = this.parseXml(principalResponse, "Account discovery");
    const principalHref = hrefValue(principalXml, "current-user-principal");
    if (!principalHref) throw new Error("iCloud did not return a CalDAV principal URL.");
    const principalUrl = absoluteUrl(principalHref, principalResponse.url || this.baseUrl);

    const homeBody = `<?xml version="1.0" encoding="UTF-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`;
    const homeResponse = await this.request(principalUrl, "PROPFIND", homeBody, 0);
    const homeXml = this.parseXml(homeResponse, "Calendar-home discovery");
    const homeHref = hrefValue(homeXml, "calendar-home-set");
    if (!homeHref) throw new Error("iCloud did not return a calendar home.");
    const homeUrl = absoluteUrl(homeHref, homeResponse.url || principalUrl);

    const calendarsBody = `<?xml version="1.0" encoding="UTF-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:resourcetype/><d:displayname/><cs:getctag/><x:calendar-color xmlns:x="http://apple.com/ns/ical/"/><c:supported-calendar-component-set/></d:prop></d:propfind>`;
    const calendarsResponse = await this.request(homeUrl, "PROPFIND", calendarsBody, 1);
    const calendarsXml = this.parseXml(calendarsResponse, "Calendar discovery");
    const calendars = [];
    for (const response of localNameElements(calendarsXml, "response")) {
      const resourceType = firstLocal(response, "resourcetype");
      if (!resourceType || !firstLocal(resourceType, "calendar")) continue;
      const supported = firstLocal(response, "supported-calendar-component-set");
      if (supported) {
        const components = localNameElements(supported, "comp").map((el) => (el.getAttribute("name") || "").toUpperCase());
        if (components.length && !components.includes("VEVENT")) continue;
      }
      const href = firstLocal(response, "href")?.textContent.trim();
      if (!href) continue;
      const url = absoluteUrl(href, calendarsResponse.url || homeUrl);
      const colorRaw = firstLocal(response, "calendar-color")?.textContent.trim() || "#7c6ff0";
      const color = /^#[0-9a-f]{6}/i.test(colorRaw) ? colorRaw.slice(0, 7) : "#7c6ff0";
      calendars.push({
        id: url,
        url,
        name: firstLocal(response, "displayname")?.textContent.trim() || "Calendar",
        color
      });
    }
    return calendars;
  }

  async getEvents(calendar, rangeStart, rangeEnd) {
    const body = `<?xml version="1.0" encoding="UTF-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data><c:expand start="${calDavTimestamp(rangeStart)}" end="${calDavTimestamp(rangeEnd)}"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${calDavTimestamp(rangeStart)}" end="${calDavTimestamp(rangeEnd)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    let response = await this.request(calendar.url, "REPORT", body, 1);
    if (response.status < 200 || response.status >= 300) {
      const fallback = body.replace(/<c:calendar-data><c:expand[^>]+\/><\/c:calendar-data>/, "<c:calendar-data/>");
      response = await this.request(calendar.url, "REPORT", fallback, 1);
    }
    const xml = this.parseXml(response, `Loading ${calendar.name}`);
    const events = [];
    for (const data of localNameElements(xml, "calendar-data")) {
      events.push(...parseCalendarData(data.textContent || "", calendar));
    }
    return events;
  }
}

class EventModal extends Modal {
  constructor(app, event) { super(app); this.event = event; }
  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("icloud-calendar-event-modal");
    contentEl.createEl("h2", { text: this.event.title });
    const meta = contentEl.createDiv({ cls: "icloud-calendar-event-meta" });
    const calendar = meta.createDiv({ cls: "icloud-calendar-event-line" });
    calendar.createSpan({ cls: "icloud-calendar-dot" }).style.backgroundColor = this.event.calendar.color;
    calendar.createSpan({ text: this.event.calendar.name });
    meta.createDiv({ cls: "icloud-calendar-event-line", text: formatEventRange(this.event) });
    if (this.event.location) meta.createDiv({ cls: "icloud-calendar-event-line", text: this.event.location });
    if (this.event.description) contentEl.createEl("p", { cls: "icloud-calendar-description", text: this.event.description });
    if (this.event.url && /^https?:\/\//i.test(this.event.url)) {
      contentEl.createEl("a", { text: "Open event link", href: this.event.url, attr: { target: "_blank", rel: "noopener" } });
    }
  }
  onClose() { this.contentEl.empty(); }
}

function formatEventRange(event) {
  if (event.allDay) {
    const inclusiveEnd = addDays(event.end, -1);
    if (dayKey(event.start) === dayKey(inclusiveEnd)) return new Intl.DateTimeFormat(undefined, { dateStyle: "full" }).format(event.start);
    return `${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(event.start)} – ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(inclusiveEnd)}`;
  }
  const sameDay = dayKey(event.start) === dayKey(event.end);
  const startFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const endFormat = new Intl.DateTimeFormat(undefined, sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
  return `${startFormat.format(event.start)} – ${endFormat.format(event.end)}`;
}

class ICloudCalendarView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.cursor = new Date();
    this.mode = plugin.settings.defaultView;
    this.calendars = [];
    this.events = [];
    this.loading = false;
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "iCloud Calendar"; }
  getIcon() { return "calendar-days"; }
  async onOpen() { await this.refresh(); }
  async refresh() {
    if (this.loading) return;
    this.loading = true;
    this.error = null;
    this.render();
    try {
      const result = await this.plugin.loadRange(this.visibleRange());
      this.calendars = result.calendars;
      this.events = result.events;
      this.plugin.lastSync = new Date();
    } catch (error) {
      this.error = error.message || String(error);
      new Notice(this.error, 8000);
    } finally {
      this.loading = false;
      this.render();
    }
  }
  visibleRange() {
    const monthStart = new Date(this.cursor.getFullYear(), this.cursor.getMonth(), 1);
    const gridStart = startOfWeek(monthStart, this.plugin.settings.weekStartsOn);
    return { start: gridStart, end: addDays(gridStart, 42) };
  }
  changeMonth(delta) { this.cursor = new Date(this.cursor.getFullYear(), this.cursor.getMonth() + delta, 1); this.refresh(); }
  render() {
    const root = this.containerEl.children[1];
    root.empty();
    root.addClass("icloud-calendar");
    const toolbar = root.createDiv({ cls: "icloud-calendar-toolbar" });
    const nav = toolbar.createDiv({ cls: "icloud-calendar-nav" });
    this.iconButton(nav, "chevron-left", "Previous month", () => this.changeMonth(-1));
    const today = nav.createEl("button", { text: "Today" });
    today.addEventListener("click", () => { this.cursor = new Date(); this.refresh(); });
    this.iconButton(nav, "chevron-right", "Next month", () => this.changeMonth(1));
    toolbar.createEl("h2", { text: new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(this.cursor) });
    const actions = toolbar.createDiv({ cls: "icloud-calendar-actions" });
    ["month", "agenda"].forEach((mode) => {
      const button = actions.createEl("button", { text: mode === "month" ? "Month" : "Agenda", cls: this.mode === mode ? "is-active" : "" });
      button.addEventListener("click", () => { this.mode = mode; this.render(); });
    });
    this.iconButton(actions, "refresh-cw", "Refresh calendars", () => this.refresh(), this.loading);

    if (!this.plugin.isConfigured()) {
      const empty = root.createDiv({ cls: "icloud-calendar-empty" });
      empty.createEl("h3", { text: "Connect your iCloud Calendar" });
      empty.createEl("p", { text: "Add your Apple Account email and an app-specific password in this plugin’s settings." });
      const button = empty.createEl("button", { text: "Open settings", cls: "mod-cta" });
      button.addEventListener("click", () => this.plugin.openSettings());
      return;
    }
    if (this.error && !this.events.length) {
      const error = root.createDiv({ cls: "icloud-calendar-error" });
      error.createEl("strong", { text: "Calendar could not be loaded" });
      error.createEl("p", { text: this.error });
      const settings = error.createEl("button", { text: "Check settings" });
      settings.addEventListener("click", () => this.plugin.openSettings());
      return;
    }
    if (this.loading && !this.events.length) {
      root.createDiv({ cls: "icloud-calendar-empty", text: "Loading iCloud calendars…" });
      return;
    }
    this.renderCalendarFilters(root);
    if (this.mode === "agenda") this.renderAgenda(root);
    else this.renderMonth(root);
    const status = root.createDiv({ cls: "icloud-calendar-status" });
    status.setText(this.loading ? "Refreshing…" : this.plugin.lastSync ? `Updated ${this.plugin.lastSync.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "");
  }
  iconButton(parent, icon, label, callback, spinning = false) {
    const button = parent.createEl("button", { cls: `clickable-icon${spinning ? " is-loading" : ""}`, attr: { "aria-label": label } });
    setIcon(button, icon);
    button.disabled = spinning;
    button.addEventListener("click", callback);
    return button;
  }
  renderCalendarFilters(root) {
    const filters = root.createDiv({ cls: "icloud-calendar-filters" });
    for (const calendar of this.calendars) {
      const hidden = this.plugin.settings.hiddenCalendarIds.includes(calendar.id);
      const button = filters.createEl("button", { cls: hidden ? "is-hidden" : "" });
      button.createSpan({ cls: "icloud-calendar-dot" }).style.backgroundColor = calendar.color;
      button.createSpan({ text: calendar.name });
      button.addEventListener("click", async () => {
        const ids = new Set(this.plugin.settings.hiddenCalendarIds);
        hidden ? ids.delete(calendar.id) : ids.add(calendar.id);
        this.plugin.settings.hiddenCalendarIds = [...ids];
        await this.plugin.saveData(this.plugin.settings);
        this.render();
      });
    }
  }
  visibleEvents() {
    const hidden = new Set(this.plugin.settings.hiddenCalendarIds);
    return this.events.filter((event) => !hidden.has(event.calendar.id)).sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
  }
  eventsForDay(date) {
    const start = startOfDay(date);
    const end = addDays(start, 1);
    return this.visibleEvents().filter((event) => event.start < end && event.end > start);
  }
  renderMonth(root) {
    const range = this.visibleRange();
    const grid = root.createDiv({ cls: "icloud-calendar-grid" });
    for (let offset = 0; offset < 7; offset += 1) {
      const weekday = addDays(range.start, offset);
      grid.createDiv({ cls: "icloud-calendar-weekday", text: new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(weekday) });
    }
    for (let offset = 0; offset < 42; offset += 1) {
      const date = addDays(range.start, offset);
      const cell = grid.createDiv({ cls: "icloud-calendar-day" });
      if (date.getMonth() !== this.cursor.getMonth()) cell.addClass("is-outside");
      if (dayKey(date) === dayKey(new Date())) cell.addClass("is-today");
      cell.createDiv({ cls: "icloud-calendar-day-number", text: String(date.getDate()) });
      const events = this.eventsForDay(date);
      events.slice(0, 3).forEach((event) => this.renderEventChip(cell, event));
      if (events.length > 3) cell.createDiv({ cls: "icloud-calendar-more", text: `+${events.length - 3} more` });
    }
  }
  renderEventChip(parent, event) {
    const chip = parent.createEl("button", { cls: "icloud-calendar-event" });
    chip.style.setProperty("--event-color", event.calendar.color);
    if (!event.allDay) chip.createSpan({ cls: "icloud-calendar-event-time", text: event.start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) });
    chip.createSpan({ cls: "icloud-calendar-event-title", text: event.title });
    chip.addEventListener("click", () => new EventModal(this.app, event).open());
  }
  renderAgenda(root) {
    const agenda = root.createDiv({ cls: "icloud-calendar-agenda" });
    const monthStart = new Date(this.cursor.getFullYear(), this.cursor.getMonth(), 1);
    const monthEnd = new Date(this.cursor.getFullYear(), this.cursor.getMonth() + 1, 1);
    let count = 0;
    for (let date = monthStart; date < monthEnd; date = addDays(date, 1)) {
      const events = this.eventsForDay(date);
      if (!events.length) continue;
      count += events.length;
      const day = agenda.createDiv({ cls: `icloud-calendar-agenda-day${dayKey(date) === dayKey(new Date()) ? " is-today" : ""}` });
      const heading = day.createDiv({ cls: "icloud-calendar-agenda-date" });
      heading.createSpan({ cls: "icloud-calendar-agenda-weekday", text: new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(date) });
      heading.createSpan({ cls: "icloud-calendar-agenda-number", text: String(date.getDate()) });
      const list = day.createDiv({ cls: "icloud-calendar-agenda-events" });
      events.forEach((event) => {
        const row = list.createEl("button", { cls: "icloud-calendar-agenda-event" });
        row.style.setProperty("--event-color", event.calendar.color);
        row.createSpan({ cls: "icloud-calendar-agenda-time", text: event.allDay ? "All day" : event.start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) });
        const detail = row.createSpan({ cls: "icloud-calendar-agenda-detail" });
        detail.createSpan({ cls: "icloud-calendar-agenda-title", text: event.title });
        if (event.location) detail.createSpan({ cls: "icloud-calendar-agenda-location", text: event.location });
        row.addEventListener("click", () => new EventModal(this.app, event).open());
      });
    }
    if (!count) agenda.createDiv({ cls: "icloud-calendar-empty", text: "No events this month." });
  }
}

class ICloudCalendarSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "iCloud Calendar" });
    containerEl.createEl("p", { cls: "setting-item-description", text: "This plugin has read-only access to Calendar. Your app-specific password is kept in Obsidian SecretStorage, not in the plugin data file." });
    new Setting(containerEl)
      .setName("Apple Account")
      .setDesc("The email address used to sign in to iCloud.")
      .addText((text) => text.setPlaceholder("name@example.com").setValue(this.plugin.settings.appleAccount).onChange(async (value) => {
        this.plugin.settings.appleAccount = value.trim(); await this.plugin.saveData(this.plugin.settings);
      }));
    new Setting(containerEl)
      .setName("App-specific password")
      .setDesc("Select or create a secret containing the app-specific password from account.apple.com.")
      .addComponent((el) => new SecretComponent(this.app, el).setValue(this.plugin.settings.passwordSecret).onChange(async (value) => {
        this.plugin.settings.passwordSecret = value; await this.plugin.saveData(this.plugin.settings);
      }));
    new Setting(containerEl)
      .setName("Test connection")
      .setDesc("Authenticate and discover calendars without changing them.")
      .addButton((button) => button.setButtonText("Test").onClick(async () => {
        button.setDisabled(true).setButtonText("Testing…");
        try {
          const calendars = await this.plugin.discoverCalendars();
          new Notice(`Connected to iCloud. Found ${calendars.length} calendar${calendars.length === 1 ? "" : "s"}.`);
        } catch (error) { new Notice(error.message || String(error), 8000); }
        finally { button.setDisabled(false).setButtonText("Test"); }
      }));
    new Setting(containerEl)
      .setName("Default view")
      .addDropdown((dropdown) => dropdown.addOption("month", "Month").addOption("agenda", "Agenda").setValue(this.plugin.settings.defaultView).onChange(async (value) => {
        this.plugin.settings.defaultView = value; await this.plugin.saveData(this.plugin.settings);
      }));
    new Setting(containerEl)
      .setName("Week starts on")
      .addDropdown((dropdown) => dropdown.addOption("0", "Sunday").addOption("1", "Monday").setValue(String(this.plugin.settings.weekStartsOn)).onChange(async (value) => {
        this.plugin.settings.weekStartsOn = Number(value); await this.plugin.saveData(this.plugin.settings); this.plugin.refreshViews();
      }));
    new Setting(containerEl)
      .setName("Automatic refresh")
      .setDesc("Refresh while Obsidian is open.")
      .addDropdown((dropdown) => dropdown.addOption("0", "Off").addOption("5", "Every 5 minutes").addOption("15", "Every 15 minutes").addOption("30", "Every 30 minutes").addOption("60", "Every hour").setValue(String(this.plugin.settings.refreshMinutes)).onChange(async (value) => {
        this.plugin.settings.refreshMinutes = Number(value); await this.plugin.saveData(this.plugin.settings); this.plugin.configureRefresh();
      }));
    containerEl.createEl("h3", { text: "Advanced" });
    new Setting(containerEl)
      .setName("CalDAV server")
      .setDesc("Leave this at the iCloud default unless Apple Support directs you otherwise.")
      .addText((text) => text.setValue(this.plugin.settings.serverUrl).onChange(async (value) => {
        this.plugin.settings.serverUrl = value.trim() || DEFAULT_SETTINGS.serverUrl; await this.plugin.saveData(this.plugin.settings);
      }));
    const help = containerEl.createEl("p", { cls: "setting-item-description" });
    help.appendText("Create or revoke app-specific passwords at ");
    help.createEl("a", { text: "account.apple.com", href: "https://account.apple.com/", attr: { target: "_blank", rel: "noopener" } });
    help.appendText(". Two-factor authentication must be enabled on your Apple Account.");
  }
}

module.exports = class ICloudCalendarPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.registerView(VIEW_TYPE, (leaf) => new ICloudCalendarView(leaf, this));
    this.addRibbonIcon("calendar-days", "Open iCloud Calendar", () => this.openCalendar());
    this.addCommand({ id: "open-icloud-calendar", name: "Open iCloud Calendar", callback: () => this.openCalendar() });
    this.addCommand({ id: "refresh-icloud-calendar", name: "Refresh iCloud Calendar", callback: () => this.refreshViews() });
    this.addSettingTab(new ICloudCalendarSettingTab(this.app, this));
    this.configureRefresh();
  }
  onunload() { this.app.workspace.detachLeavesOfType(VIEW_TYPE); }
  isConfigured() {
    return Boolean(this.settings.appleAccount && this.settings.passwordSecret && this.app.secretStorage.getSecret(this.settings.passwordSecret));
  }
  password() {
    if (!this.settings.passwordSecret) throw new Error("Choose an app-specific password in iCloud Calendar settings.");
    const password = this.app.secretStorage.getSecret(this.settings.passwordSecret);
    if (!password) throw new Error("The selected app-specific password could not be found in Obsidian SecretStorage.");
    return password;
  }
  client() {
    if (!this.settings.appleAccount) throw new Error("Enter your Apple Account email in iCloud Calendar settings.");
    return new CalDavClient(this.settings, this.password());
  }
  async discoverCalendars() { return this.client().discoverCalendars(); }
  async loadRange(range) {
    const client = this.client();
    const calendars = await client.discoverCalendars();
    const results = await Promise.allSettled(calendars.map((calendar) => client.getEvents(calendar, range.start, range.end)));
    const failed = results.filter((result) => result.status === "rejected");
    if (failed.length === results.length && results.length) throw failed[0].reason;
    if (failed.length) new Notice(`${failed.length} iCloud calendar${failed.length === 1 ? "" : "s"} could not be loaded.`);
    return { calendars, events: results.flatMap((result) => result.status === "fulfilled" ? result.value : []) };
  }
  async openCalendar() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }
  refreshViews() {
    this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => leaf.view.refresh());
  }
  configureRefresh() {
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    if (this.settings.refreshMinutes > 0) {
      this.refreshTimer = window.setInterval(() => this.refreshViews(), this.settings.refreshMinutes * 60000);
      this.registerInterval(this.refreshTimer);
    }
  }
  openSettings() {
    this.app.setting.open();
    this.app.setting.openTabById(this.manifest.id);
  }
};
