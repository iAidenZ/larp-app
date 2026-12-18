/*
 * Larp - syncs fake game activity (Playing / Streaming) with Game Presence
 */

import { definePluginSettings } from "@api/Settings";
import { showNotification } from "@api/Notifications";
import { addSettingsPanelButton, removeSettingsPanelButton } from "@plugins/philsPluginLibrary";
import definePlugin, { OptionType } from "@utils/types";
import { findStoreLazy } from "@webpack";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { FluxDispatcher, Menu, UserStore } from "@webpack/common";

const PresenceStore = findStoreLazy("PresenceStore");

const SOCKET_ID = "Larp";
let streaming = false;
let enabled = false;
let lastSig: string | null = null;
let startedAt = Date.now();
let startedName: string | null = null;
let active = false;
let failures = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;

const settings = definePluginSettings({
    details: {
        type: OptionType.STRING,
        description: "Second line of the status (optional)",
        default: ""
    },
    url: {
        type: OptionType.STRING,
        description: "Stream link. Must be a twitch.tv or youtube.com URL, or the purple status won't show",
        default: "https://twitch.tv/discord"
    },
    appId: {
        type: OptionType.STRING,
        description: "Fallback application ID if Game Presence doesn't supply one",
        default: ""
    },
    platform: {
        type: OptionType.SELECT,
        description: "Which badge icon shows next to 'Streaming'",
        options: [
            { label: "Mobile (purple phone)", value: "android", default: true },
            { label: "Desktop", value: "desktop" }
        ]
    },
    bridgePort: {
        type: OptionType.STRING,
        description: "Port Game Presence's bridge server is running on",
        default: "47991"
    },
    pollMs: {
        type: OptionType.NUMBER,
        description: "How often to check Game Presence (ms)",
        default: 4000
    },
    mirrorAny: {
        type: OptionType.BOOLEAN,
        description: "When Game Presence has nothing running, stream whatever other activity you're showing (Spotify, detected games, etc.)",
        default: true
    },
    cloneTime: {
        type: OptionType.BOOLEAN,
        description: "When cloning an activity, copy their elapsed time too. Off = your timer starts when you clone",
        default: true
    }
});

function StreamIcon(props: any) {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" {...props}>
            <path d="M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-5l-3 3-3-3H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm7 4v5l4-2.5L11 8z" />
        </svg>
    );
}

function setActivity(activity: any) {
    FluxDispatcher.dispatch({
        type: "LOCAL_ACTIVITY_UPDATE",
        activity,
        socketId: SOCKET_ID
    });
}

function notifyStreamingState(message: string) {
    showNotification({
        title: "Larp",
        body: message
    });
}

// ---------- Activity cloner ----------
let cloneActive = false;
let cloneLive = false;
let cloneTargetId: string | null = null;
let cloneSig: string | null = null;
let cloneStartedAt = Date.now();
let cloneTimer: ReturnType<typeof setInterval> | null = null;

function getTargetActivity(userId: string) {
    try {
        const acts: any[] = PresenceStore.getActivities(userId) ?? [];
        return acts.find(x => x && x.type !== 4 && x.name) ?? null; // skip custom status
    } catch {
        return null;
    }
}

function applyClone(userId: string): boolean {
    const a = getTargetActivity(userId);
    if (!a) {
        if (cloneSig !== null) {
            setActivity(null); // they stopped, so clear ours
            cloneSig = null;
        }
        return false;
    }
    const clone = {
        application_id: a.application_id,
        name: a.name,
        details: a.details,
        state: a.state,
        type: a.type,
        url: a.url,
        timestamps: settings.store.cloneTime ? a.timestamps : { start: cloneStartedAt },
        assets: a.assets,
        party: a.party
    };
    const sig = JSON.stringify(clone);
    if (sig === cloneSig) return true; // nothing changed
    cloneSig = sig;
    setActivity(clone);
    return true;
}

function onPresenceUpdates({ updates }: any) {
    if (!cloneLive || !cloneTargetId) return;
    if (updates?.some((u: any) => u.user?.id === cloneTargetId)) applyClone(cloneTargetId);
}

function stopClone() {
    FluxDispatcher.unsubscribe("PRESENCE_UPDATES", onPresenceUpdates);
    if (cloneTimer) clearInterval(cloneTimer);
    cloneTimer = null;
    const wasActive = cloneActive;
    cloneActive = false;
    cloneLive = false;
    cloneTargetId = null;
    cloneSig = null;
    lastSig = null; // let the normal stream logic redraw if needed
    if (wasActive) {
        setActivity(null);
        notifyStreamingState("Clone: Off");
    }
}

function startClone(userId: string, live: boolean) {
    stopClone();
    cloneActive = true;
    cloneLive = live;
    cloneTargetId = userId;
    cloneStartedAt = Date.now();
    const ok = applyClone(userId);
    if (live) {
        FluxDispatcher.subscribe("PRESENCE_UPDATES", onPresenceUpdates);
        // backup check in case an event is missed
        cloneTimer = setInterval(() => cloneTargetId && applyClone(cloneTargetId), 5000);
        notifyStreamingState(ok ? "Clone: Live" : "Clone: Live (waiting for activity)");
    } else {
        notifyStreamingState(ok ? "Activity cloned" : "Nothing to clone");
        if (!ok) stopClone();
    }
}

const userContextPatch: NavContextMenuPatchCallback = (children, { user }: any) => {
    if (!user || user.id === UserStore.getCurrentUser()?.id) return;
    children.push(
        <Menu.MenuSeparator />,
        <Menu.MenuItem id="larp-clone-once" label="Clone activity (once)" action={() => startClone(user.id, false)} />,
        <Menu.MenuItem id="larp-clone-live" label="Clone activity (live)" action={() => startClone(user.id, true)} />
    );
    if (cloneActive) {
        children.push(
            <Menu.MenuItem id="larp-clone-stop" label="Stop cloning" color="danger" action={stopClone} />
        );
    }
};

async function fetchNow(): Promise<{ name: string | null; appId: string | null; mode?: string } | undefined> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    try {
        const res = await fetch(`http://127.0.0.1:${settings.store.bridgePort}/now`, {
            signal: controller.signal
        });
        clearTimeout(timeout);
        if (!res.ok) return undefined;
        return await res.json();
    } catch {
        clearTimeout(timeout);
        return undefined;
    }
}

function currentOtherActivity(): { name: string; appId: string | null; details: string | null } | null {
    try {
        const me = UserStore.getCurrentUser()?.id;
        if (!me) return null;
        const acts: any[] = PresenceStore.getActivities(me) ?? [];
        // skip streams (type 1) and custom status (type 4)
        const a = acts.find(x => x && x.type !== 1 && x.type !== 4 && x.name);
        return a ? { name: a.name, appId: a.application_id ?? null, details: a.details ?? null } : null;
    } catch {
        return null;
    }
}

async function poll() {
    if (!active || !enabled || cloneActive) return;

    const data = await fetchNow();
    if (!active || !enabled || cloneActive) return; // may have been turned off while waiting

    if (data === undefined) {
        // bridge didn't answer: only turn off after 3 failed checks in a row
        failures++;
        if (failures < 3) return;
    } else {
        failures = 0;
    }
    const mode = data?.mode ?? "stream";
    let name = mode === "playing" ? null : (data?.name ?? null);
    let appId = data?.appId ?? null;
    let details: string | null = null;
    if (!name && settings.store.mirrorAny) {
        const other = currentOtherActivity();
        if (other) {
            name = other.name;
            appId = other.appId;
            details = other.details;
        }
    }

    if (!name) {
        if (streaming) {
            setActivity(null);
            streaming = false;
            lastSig = null;
            notifyStreamingState("Streaming: Off");
            console.log("[Larp] Game Presence shows nothing running, turned off.");
        }
        return;
    }

    const sig = [name, appId, details, mode, settings.store.details, settings.store.url, settings.store.platform].join("|");
    if (sig === lastSig && streaming) return; // nothing changed, don't redispatch

    const wasStreaming = streaming;

    const ps = mode === "playstation";
    if (!wasStreaming || name !== startedName) {
        startedAt = Date.now();
        startedName = name;
    }
    setActivity({
        application_id: appId || settings.store.appId || "0",
        name,
        details: settings.store.details || details || undefined,
        type: ps ? 0 : 1, // 0 = Playing, 1 = Streaming
        url: ps ? undefined : settings.store.url,
        timestamps: { start: startedAt },
        flags: 1,
        platform: ps ? "ps5" : (settings.store.platform || "android")
    });
    streaming = true;
    lastSig = sig;
    if (!wasStreaming) notifyStreamingState(`Streaming: On${name ? ` - ${name}` : ""}`);
    console.log("[Larp] Streaming ->", name, "platform:", settings.store.platform || "android");
}

async function pollLoop() {
    if (!active) return;
    await poll();
    if (!active) return;
    pollTimer = setTimeout(pollLoop, settings.store.pollMs || 4000);
}

function toggleManual() {
    enabled = !enabled;
    if (!enabled) {
        if (streaming) {
            setActivity(null);
            streaming = false;
            lastSig = null;
        }
        notifyStreamingState("Streaming: Off");
    } else {
        failures = 3; // skip the failed-check wait so the first click acts right away
        poll();
    }
}
export default definePlugin({
    name: "Larp",
    description: "Fake game activity (Playing / Streaming) synced with Game Presence",
    authors: [{ name: "Me", id: 0n }],
    dependencies: ["PhilsPluginLibrary"],
    settings,
    contextMenus: { "user-context": userContextPatch },

    start() {
        addSettingsPanelButton({
            name: "larp",
            icon: StreamIcon,
            tooltipText: "Toggle Larp",
            onClick: toggleManual
        });
        active = true;
        pollLoop();
    },

    stop() {
        active = false;
        enabled = false;
        failures = 0;
        lastSig = null;
        removeSettingsPanelButton("larp");
        if (pollTimer) clearTimeout(pollTimer);
        stopClone();
        if (streaming) {
            setActivity(null);
            streaming = false;
            notifyStreamingState("Streaming: Off");
        }
    }
});
