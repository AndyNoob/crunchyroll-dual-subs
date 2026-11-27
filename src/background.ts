import browser, {type Runtime, type Tabs} from "webextension-polyfill";
import {bundleCues, getPlaybackBlockedUntil, notifyCueRefresh} from "./handlers/manager";
import {grabSelectedProfile, handleProfiles} from "./handlers/profiles";
import {grabEpisodeManifest, handleEpisodeManifest} from "./handlers/episode";
import {getScopedPreference, resolvePreference, setPreference} from "./handlers/preferences";
import {
  addToAllProfiles,
  getFromAllProfiles,
  getProfile,
  mapProfile, type Profile,
  type RawProfile,
  setProfile
} from "./data/profiles";
import {getGuid, shortenUrl} from "./utils";
import type {PreferencePatch, PreferenceScope} from "./data/preferences";
import {findEpisodeGuid, findSeasonGuid, getEpisodeManifest, manifestMap} from "./data/episode";
import {grabSubtitleManifest, handleSubtitleManifest} from "./handlers/subtitles/loader";
import {getCachedSubtitleManifest, removeCachedCues, removeCachedSubtitleManifest} from "./handlers/subtitles/cacher";
import type {ScopedPreferenceRequest} from "./ui/popup/scoped-options";

console.log("[dual-sub] background loaded");

(globalThis as any).removeGuidCache = async (guid: string) => {
  await removeCachedCues(guid);
  await removeCachedSubtitleManifest(guid);
};

// content/popup –– background messaging
browser.runtime.onMessage.addListener(async (msg: any, sender: Runtime.MessageSender) => {
  const tab = sender.tab;
  const isPopup = tab == null || tab?.url?.includes("-extension://");
  console.log("incoming message from", tab?.url, msg);
  if (isPopup) return await receivePopupMsg(msg);
  else return await receiveContentMsg(msg, sender);
});
// content tab URL updates
browser.tabs.onUpdated.addListener(receiveTabUpdate);
// extension update notification (pretty much useless)
browser.runtime.onUpdateAvailable.addListener(receiveUpdateNotif);
// port connection with content/popup to hopefully keep background service worker alive
// and also to clean up anything left behind when connection severs
browser.runtime.onConnect.addListener((port) => {
  // clean up masks
  if (port.name === "sidebar-channel") {
    console.log("[side bar] sidebar has been opened.");

    port.onDisconnect.addListener(() => {
      browser.tabs.query({url: "https://*.crunchyroll.com/*"})
        .then((tabs) => {
          if (!tabs || tabs.length === 0) return;
          for (const tab of tabs) {
            if (!tab.url?.includes("/watch/")) continue;
            browser.tabs.sendMessage(tab.id!, {type: "CLEAR_MOVING"})
              .catch(e => console.error("[side bar] failed to clear moving on side bar close", tab, e));
          }
          console.log("[side bar] sidebar has been closed.");
        });
    });
  }
});
browser.action.onClicked.addListener(async (tab) => {
  if (/(android)/i.test(navigator.userAgent)) {
    await browser.tabs.create({
      url: browser.runtime.getURL(`static/popup.html?originalTab=${tab.id}`)
    });
  } else await openSidebar(tab);
});

async function openSidebar(tab: Tabs.Tab) {
  if (browser.sidebarAction) {
    await browser.sidebarAction.open();
  } else {
    // @ts-ignore
    await chrome.sidePanel.open({tabId: tab.id});
  }
}

async function resolveSubManifest(tabId: number) {
  let manifest = getEpisodeManifest(tabId);
  if (!manifest) {
    console.log("[resolveSubManifest] episode manifest not found, loading...");
    manifest = await grabEpisodeManifest(tabId).catch(e => {
      console.error("[resolveSubManifest] couldn't load episode manifest (what?)", e);
      return undefined;
    });
    if (!manifest) {
      throw new Error("[resolveSubManifest] couldn't load episode manifest");
    }
  }
  let val = await getCachedSubtitleManifest(manifest, true);
  if (!val) {
    console.log("[resolveSubManifest] sub manifest not found, loading...");
  }
  return val ?? (await grabSubtitleManifest(tabId));
}

async function receiveContentMsg(msg: any, sender: Runtime.MessageSender) {
  const isValid: boolean = sender.tab != null && sender.tab.id != null && sender.tab.id >= 0;
  if (!isValid) return Promise.reject();
  const tabId: number = sender.tab!.id!;
  switch (msg?.type) {
    case "GET_CUES":
    case "REFRESH_CUES": {
      const refresh = msg?.type === "REFRESH_CUES";
      return await bundleCues(tabId, refresh);
    }
    case "GET_CHOICES": {
      console.groupCollapsed(`[receiveContentMsg] GET_MANIFEST(${tabId}): retrieving...`);
      try {
        return await resolveSubManifest(tabId);
      } finally {
        console.groupEnd();
      }
    }
    case "GET_PREFERENCE":
      await grabEpisodeManifest(tabId).catch(e => {
        console.error("[get preference] failed to grab episode manifest", e);
      });
      const preference = await resolvePreference(
        getProfile(tabId) ?? await grabSelectedProfile(tabId),
        findSeasonGuid(tabId)!,
        findEpisodeGuid(tabId)!
      ).catch(e => {
        console.error("[get preference] failed to resolve preference", e);
      });
      console.log("[receiveContentMsg] GET_PREFERENCE", preference);
      return preference;
    case "SET_PREFERENCE":
      if (msg.scope !== "global" && !getEpisodeManifest(tabId)) {
        console.log("[receiveContentMsg] SET_PREFERENCE: manifest not found, loading...");
        await grabEpisodeManifest(tabId);
      }
      const scope: PreferenceScope = msg.scope ?? "global";
      const set = await setPreference(scope,
        getProfile(tabId) ?? await grabSelectedProfile(tabId),
        msg.pref!,
        findSeasonGuid(tabId),
        findEpisodeGuid(tabId)
      );
      browser.runtime.sendMessage({type: "REFRESH_POPUP"})
        .then(() => console.log("[receiveContentMsg] SET_PREFERENCE: refreshed popup"))
        .catch(e => console.error(e));
      console.log(`[receiveContentMsg] SET_PREFERENCE(${scope}): done`, msg, set);
      break;
    case "REFRESH_TAB": {
      return browser.tabs.reload(tabId);
    }
    case "MONKEY_PATCH_UPDATE": {
      const {detail} = msg;
      console.log(`[receiveContentMsg] MONKEY_PATCH_UPDATE(${detail.type})`, detail.payload);
      switch (detail.type) {
        case "playback": {
          const epsManifest = await grabEpisodeManifest(tabId);
          try {
            await handleSubtitleManifest(epsManifest, detail.payload);
            await refreshCues(tabId);
          } finally {
            currentlyLoading.delete(tabId);
          }
          return true;
        }
        case "manifest": {
          return await handleEpisodeManifest(tabId, detail.payload);
        }
        case "profiles": {
          return handleProfiles(tabId, detail.payload);
        }
        case "patch_profile": {
          const newProfile = mapProfile(detail.payload as RawProfile);
          if (newProfile.isSelected) {
            console.log("[receiveContentMsg] new profile applying...");
            setProfile(tabId, newProfile);
            await clearCues(tabId);
            await refreshCues(tabId, newProfile);
            console.log("[receiveContentMsg] rebundled cues after profile patching");
            console.log("[receiveContentMsg] new profile applied");
          }
          addToAllProfiles(newProfile);
          break;
        }
      }
      break;
    }
    case "OPEN_POPUP": {
      await openSidebar(sender.tab!);
      break;
    }
    default: {
      console.error("[receiveContentMsg] unknown message received", msg);
    }
  }
}

async function receivePopupMsg(msg: any) {
  const tabId: number = msg.tabId;
  try {
    switch (msg.type) {
      case "GET_CONTEXT": {
        console.groupCollapsed(`[receivePopupMsg] GET_CONTEXT(${tabId}): retrieving...`);
        await grabEpisodeManifest(tabId);
        const seasonGuid = findSeasonGuid(tabId);
        const episodeGuid = findEpisodeGuid(tabId);
        const currentProfile = await grabSelectedProfile(tabId);
        const response = {
          seasonGuid,
          episodeGuid,
          currentProfile
        };
        console.log(response);
        return response;
      }
      case "GET_MANIFEST": {
        console.groupCollapsed(`[receivePopupMsg] GET_MANIFEST(${tabId}): retrieving...`);
        const manifest = await resolveSubManifest(tabId);
        console.log(manifest);
        return manifest;
      }
      case "GET_SCOPED_PREFERENCE": {
        console.groupCollapsed(`[receivePopupMsg] GET_SCOPED_PREFERENCE(${tabId}): retrieving...`);
        let req: ScopedPreferenceRequest = msg;
        const seasonGuid = req.seasonGuid;
        const episodeGuid = req.episodeGuid;
        const profileId = req.profileId;
        const scope = req.scope;

        console.log({
          seasonGuid, episodeGuid, profileId, scope
        });

        let profile = await resolveProfile(tabId, profileId);
        if (!profile) {
          console.log(`still could not find profile ${profileId}`);
          return Promise.reject("failed to find profile");
        }

        const pref = await getScopedPreference(scope, profile, seasonGuid, episodeGuid);
        console.log("pref is", pref);
        return pref;
      }
      case "SET_SCOPED_PREFERENCE": {
        console.groupCollapsed(`[receivePopupMsg] SET_SCOPED_PREFERENCE(${tabId}): applying new pref...`);
        const pref: PreferencePatch = msg.pref;
        const seasonGuid: string = msg.seasonGuid;
        const episodeGuid: string = msg.episodeGuid;
        const profileId: string = msg.profileId;
        const scope: PreferenceScope = msg.scope;

        console.log(pref);
        console.log(scope);
        console.log({
          seasonGuid, episodeGuid, profileId
        });

        let profile = await resolveProfile(tabId, profileId);
        if (!profile) {
          console.log(`still could not find profile ${profileId}`);
          return Promise.reject("failed to find profile");
        }

        const newPref = await setPreference(scope, profile, pref, seasonGuid, episodeGuid);
        console.log("new pref is", await resolvePreference(profile, seasonGuid, episodeGuid));
        return newPref;
      }
      case "GET_PLAYBACK_BLOCK_STATUS": {
        return {
          blockedUntil: getPlaybackBlockedUntil()
        };
      }
      default: {
        console.error("[receivePopupMsg] unknown message received", msg);
      }
    }
  } finally {
    console.groupEnd();
  }
}

async function resolveProfile(tabId: number, profileId: string) {
  let profile = getFromAllProfiles(profileId);
  if (!profile) {
    console.log("re-trying profile search");
    await grabSelectedProfile(tabId);
    profile = getFromAllProfiles(profileId);
  }
  return profile;
}

async function clearCues(tabId: number) {
  await browser.tabs.sendMessage(tabId, {type: "CLEAR_CUES"});
}

async function refreshCues(tabId: number, profile: Profile | undefined = undefined) {
  notifyCueRefresh(tabId, await bundleCues(tabId, false, profile));
}

const currentlyLoading = new Map<number, string>();

async function receiveTabUpdate(tabId: number, changeInfo: Tabs.OnUpdatedChangeInfoType, tab: Tabs.Tab) {
  if (!changeInfo.url || !tab.url) return;
  const url = changeInfo.url;
  if (!url.includes("/watch/")) {
    manifestMap.delete(tabId);
    console.log(`[tab update] removed manifest for tab ${tabId}`);
    browser.extension.getViews({type: "popup"}).forEach(p => p.close());
    return;
  }
  const manifest = manifestMap.get(tabId);
  const oldGuid = manifest?.episodeGuid;
  const newGuid = getGuid(url);
  console.log(`[tab update] ${oldGuid} -> ${newGuid}`);
  if (newGuid === oldGuid) return;
  if (currentlyLoading.has(tabId)) return;
  console.log(`[tab update] new tab url for tab ${tabId} is ${shortenUrl(url)}`);
  manifestMap.delete(tabId);
  currentlyLoading.set(tabId, newGuid!);
  try {
    await clearCues(tabId);
  } catch (e) {
    console.warn(`[dual-sub] failed to clear cues for tab ${tabId}`, e);
  }
  console.log(`[dual-sub] cleared cues on tab ${tabId}, waiting for playback monkey patch update`);
}

function receiveUpdateNotif(details: Runtime.OnUpdateAvailableDetailsType) {
  browser.tabs.query({url: "*://*.crunchyroll.com/*"}).then(tabs => {
    console.groupCollapsed(`[receiveUpdateNotif] received update ${details.version}`);
    for (const tab of tabs) {
      if (tab.id == null) continue;

      browser.tabs.sendMessage(tab.id, {
        type: "UPDATE_AVAILABLE",
        version: details.version
      })
        .then(() => console.log(`${tab.id}: sent`))
        .catch(e => console.warn(`${tab.id}: failed`, e));
    }
    console.groupEnd();
  });
}