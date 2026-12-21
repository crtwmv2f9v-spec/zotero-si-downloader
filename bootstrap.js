var chromeHandle = null;

function install(data, reason) {}

function uninstall(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  const aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"].getService(
    Components.interfaces.amIAddonManagerStartup
  );
  const manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "zotero-si-downloader", rootURI + "content/"],
  ]);

  const ctx = { id, version, rootURI };
  ctx._globalThis = ctx;
  for (const script of ["download-engine.js", "publishers.js", "download-tasks.js", "task-panel.js", "si-downloader.js"]) {
    Services.scriptloader.loadSubScript(`${rootURI}content/scripts/${script}`, ctx);
  }
  await Zotero.SIDownloader?.onStartup({ id, version, rootURI });
}

async function onMainWindowLoad({ window }, reason) {
  await Zotero.SIDownloader?.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, reason) {
  await Zotero.SIDownloader?.onMainWindowUnload(window);
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }

  try {
    await Zotero.SIDownloader?.onShutdown();
  } catch (e) {
    Zotero.logError(e);
  }

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}
