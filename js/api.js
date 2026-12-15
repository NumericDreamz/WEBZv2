// js/api.js
// eFactoryPro OData Client & Normalizer for ATS Portal
(function () {
  "use strict";

  console.log("[Portal] api.js loaded");

  const EFP_CFG_KEY = "ats_efp_api_cfg_v1";
  const CACHE_KEY = "ats_efp_tasks_cache_v1";
  const CACHE_TTL_MS = 60 * 1000; // 1 minute memory/session debounce

  const DEFAULTS = {
    mode: "proxy", // "proxy" (via Apps Script) or "direct" (browser fetch)
    baseUrl: "https://work.efactorypro.com/tasks/odata/tasks",
    token: "",
    siteFilter: "", // Optional OData $filter e.g. "Site eq 'Longview'"
    top: 250
  };

  function getSettings() {
    try {
      const raw = localStorage.getItem(EFP_CFG_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return Object.assign({}, DEFAULTS, parsed);
    } catch (_) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function saveSettings(partial) {
    const next = Object.assign({}, getSettings(), partial || {});
    try {
      localStorage.setItem(EFP_CFG_KEY, JSON.stringify(next));
    } catch (_) {}
    // Bust cache on settings change
    try { sessionStorage.removeItem(CACHE_KEY); } catch (_) {}
    return next;
  }

  function buildODataUrl(cfg, extraFilter) {
    const base = String(cfg.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, "");
    const params = new URLSearchParams();
    params.set("$top", String(cfg.top || 250));
    params.set("$orderby", "CreatedDate desc");

    const filters = [];
    if (cfg.siteFilter && cfg.siteFilter.trim()) {
      filters.push(`(${cfg.siteFilter.trim()})`);
    }
    if (extraFilter && extraFilter.trim()) {
      filters.push(`(${extraFilter.trim()})`);
    }
    if (filters.length) {
      params.set("$filter", filters.join(" and "));
    }

    return `${base}?${params.toString()}`;
  }

  function jsonpProxy(action, extraParams, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const envCfg = window.PortalApp?.Env?.getRemoteConfig?.() || {};
      const webAppUrl = String(envCfg.webAppUrl || window.PORTALSTATE_WEBAPP_URL || "").trim();
      const portalToken = String(envCfg.token || window.PORTALSTATE_TOKEN || "").trim();

      if (!webAppUrl || !portalToken) {
        return reject(new Error("Missing Portal WebApp URL or Token."));
      }

      const cbName = "__efp_proxy_cb_" + Date.now() + "_" + Math.floor(Math.random() * 1e6);
      const script = document.createElement("script");
      let done = false;

      function cleanup() {
        if (script.parentNode) script.parentNode.removeChild(script);
        try { delete window[cbName]; } catch (_) { window[cbName] = undefined; }
      }

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error("eFactoryPro proxy timeout"));
      }, timeoutMs);

      window[cbName] = (data) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cleanup();
        resolve(data);
      };

      const url = new URL(webAppUrl);
      url.searchParams.set("action", action);
      url.searchParams.set("token", portalToken);
      url.searchParams.set("_", String(Date.now()));
      url.searchParams.set("callback", cbName);

      if (extraParams && typeof extraParams === "object") {
        for (const [k, v] of Object.entries(extraParams)) {
          if (v !== undefined && v !== null && v !== "") {
            url.searchParams.set(k, String(v));
          }
        }
      }

      script.src = url.toString();
      script.onerror = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cleanup();
        reject(new Error("eFactoryPro proxy network error"));
      };

      document.body.appendChild(script);
    });
  }

  async function fetchRawOData(opts = {}) {
    const cfg = getSettings();
    const force = !!opts.force;

    if (!force) {
      try {
        const cachedRaw = sessionStorage.getItem(CACHE_KEY);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw);
          if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS && Array.isArray(cached.rows)) {
            return cached.rows;
          }
        }
      } catch (_) {}
    }

    const odataUrl = buildODataUrl(cfg, opts.filter || "");
    let rows = [];

    if (cfg.mode === "direct") {
      const headers = { "Accept": "application/json" };
      if (cfg.token) {
        headers["Authorization"] = cfg.token.startsWith("Bearer ") ? cfg.token : `Bearer ${cfg.token}`;
      }
      const res = await fetch(odataUrl, { method: "GET", headers });
      if (!res.ok) {
        throw new Error(`eFactoryPro HTTP ${res.status}: ${res.statusText}`);
      }
      const json = await res.json();
      rows = Array.isArray(json?.value) ? json.value : (Array.isArray(json) ? json : []);
    } else {
      // Proxy through Google Apps Script (action=efp_tasks)
      const res = await jsonpProxy("efp_tasks", {
        odataUrl: odataUrl,
        efpToken: cfg.token || ""
      });
      if (!res || res.ok !== true) {
        throw new Error(res?.error || "Proxy failed to fetch eFactoryPro tasks");
      }
      rows = Array.isArray(res.items) ? res.items : (Array.isArray(res.value) ? res.value : []);
    }

    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), rows }));
    } catch (_) {}

    return rows;
  }

  // Maps raw eFactoryPro OData fields -> Backlog item format
  function mapToBacklogItem(raw) {
    const taskNum =
      raw.TaskNumber ??
      raw.TaskId ??
      raw.WorkOrderNumber ??
      raw.Id ??
      "";

    const desc =
      raw.Description ??
      raw.TaskDescription ??
      raw.Summary ??
      raw.Title ??
      "";

    return Object.assign({}, raw, {
      task: String(taskNum).trim(),
      description: String(desc).trim(),
      "Asset ID": raw.AssetId ?? raw.EquipmentId ?? "",
      "Asset Description": raw.AssetDescription ?? raw.EquipmentDescription ?? "",
      "Priority": raw.Priority ?? raw.WorkOrderPriority ?? "",
      "Work Order Type": raw.WorkOrderType ?? raw.TaskType ?? "",
      "Assigned To": raw.AssignedTechnician ?? raw.AssignedTo ?? "",
      "Created Date": raw.CreatedDate ?? raw.WorkOrderDateTime ?? "",
      "EFP Status": raw.Status ?? raw.WorkOrderStatus ?? ""
    });
  }

  // Maps raw eFactoryPro OData fields -> Status Monitor item format
  function mapToStatusItem(raw) {
    return {
      workOrderNumber: String(raw.WorkOrderNumber ?? raw.TaskNumber ?? raw.Id ?? "").trim(),
      operationalStatus: String(raw.OperationalStatus ?? raw.EquipmentStatus ?? "").trim(),
      workOrderStatus: String(raw.WorkOrderStatus ?? raw.Status ?? "").trim(),
      workOrderDescription: String(raw.Description ?? raw.WorkOrderDescription ?? "").trim(),
      assetId: String(raw.AssetId ?? "").trim(),
      equipmentId: String(raw.EquipmentId ?? "").trim(),
      assetDescription: String(raw.AssetDescription ?? raw.EquipmentDescription ?? "").trim(),
      equipmentCriticality: String(raw.EquipmentCriticality ?? raw.Criticality ?? "").trim(),
      workOrderPriority: String(raw.WorkOrderPriority ?? raw.Priority ?? "").trim(),
      workOrderType: String(raw.WorkOrderType ?? raw.TaskType ?? "").trim(),
      taskTemplate: String(raw.TaskTemplate ?? "").trim(),
      site: String(raw.Site ?? "").trim(),
      subLocation: String(raw.SubLocation ?? raw.Location ?? "").trim(),
      bldgLocation: String(raw.BldgLocation ?? "").trim(),
      workOrderDateTime: String(raw.WorkOrderDateTime ?? raw.CreatedDate ?? "").trim(),
      escalatedAt: String(raw.EscalatedAt ?? raw.ModifiedDate ?? raw.CreatedDate ?? "").trim(),
      assignedTechnician: String(raw.AssignedTechnician ?? raw.AssignedTo ?? "").trim(),
      notes: String(raw.Notes ?? raw.Comments ?? "").trim(),
      resolvedAt: String(raw.ResolvedAt ?? raw.CompletedDate ?? "").trim()
    };
  }

  async function getBacklog(opts = {}) {
    const rows = await fetchRawOData(opts);
    const limit = Number(opts.limit || 200);

    // Filter out closed/canceled tasks unless already tracked locally
    const openRows = rows.filter((r) => {
      const st = String(r.WorkOrderStatus ?? r.Status ?? "").trim().toLowerCase();
      return st !== "closed" && st !== "canceled" && st !== "cancelled";
    });

    const items = openRows.slice(0, limit).map(mapToBacklogItem);
    const columns = [
      "Asset ID",
      "Asset Description",
      "Priority",
      "Work Order Type",
      "Assigned To",
      "Created Date",
      "EFP Status"
    ];

    return { ok: true, items, columns };
  }

  async function getStatusItems(opts = {}) {
    const rows = await fetchRawOData(opts);

    // Include items flagged Down/Reduced or recently completed escalations
    const mapped = rows.map(mapToStatusItem).filter((it) => {
      const op = it.operationalStatus.toLowerCase();
      const ws = it.workOrderStatus.toLowerCase();
      return op === "down" || op === "reduced" || ws === "complete" || ws === "completed" || !!it.resolvedAt;
    });

    return { ok: true, items: mapped };
  }

  window.PortalApp = window.PortalApp || {};
  window.PortalApp.EFP = {
    getSettings,
    saveSettings,
    fetchRawOData,
    getBacklog,
    getStatusItems
  };
})();
