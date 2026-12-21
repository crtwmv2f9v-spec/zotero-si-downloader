import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

export function loadInternal(opts) {
  return loadPlugin(opts)._internal;
}

export function loadPlugin({ request, attachments = [], io = {}, sourcePath, xhr, zotero = {}, services = {}, classes = {} } = {}) {
  const source = fs.readFileSync(sourcePath ?? new URL("../content/scripts/si-downloader.js", import.meta.url), "utf8");
  const context = {
    XMLHttpRequest: xhr,
    Components: { classes, interfaces: {}, results: {} },
    Services: services,
    ChromeUtils: {},
    IOUtils: io,
    PathUtils: {
      join: (...parts) => path.join(...parts),
      parent: (p) => path.dirname(p),
      filename: (p) => path.basename(p),
    },
    Zotero: {
      HTTP: { request },
      Attachments: { LINK_MODE_LINKED_URL: 3, LINK_MODE_LINKED_FILE: 2 },
      debug() {},
      logError() {},
      File: {
        getValidFileName(name) {
          return String(name || "")
            .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
            .replace(/[. ]+$/g, "");
        },
      },
      Items: {
        get() {
          return attachments;
        },
      },
      ...zotero,
    },
    URL,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Set,
    Map,
    Promise,
    Date,
    Math,
    JSON,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.createContext(context);
  for (const name of ["download-engine.js", "publishers.js", "download-tasks.js", "task-panel.js"]) {
    const filename = "content/scripts/" + name;
    vm.runInContext(fs.readFileSync(new URL("../" + filename, import.meta.url), "utf8"), context, { filename });
  }
  vm.runInContext(source, context, { filename: "content/scripts/si-downloader.js" });
  return context.Zotero.SIDownloader;
}

export function makeItem(fields = {}) {
  return {
    getField(key) {
      return fields[key] || "";
    },
    getAttachments() {
      return [];
    },
  };
}

export function makeAttachment({ title = "", url = "", filename = "" } = {}) {
  return {
    getField(key) {
      if (key === "title") return title;
      if (key === "url") return url;
      return "";
    },
    attachmentFilename: filename,
  };
}
