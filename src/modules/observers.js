// observers.js
// This module exports mutation observer and image processing logic.
import {
    collectShadowRoots,
    disableVideo,
    enableVideo,
    isImageTooSmall,
    listenToEvent,
    processNode,
    updateBGvideoStatus,
    getEffectiveSrc,
} from "./helpers.js";

import { addShadowRootStyle, applyBlurryStart } from "./style.js";
import { processImage, processVideo } from "./processing2.js";
import { STATUSES } from "../constants.js";
let mutationObserver, _settings;
let videosInProcess = [];
// shadow roots whose existing content has already been scanned and styled
const seenShadowRoots = new WeakSet();

const OBSERVER_OPTIONS = {
    childList: true,
    characterData: false,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
};
// tracks whether the user disabled video detection from the video player
// toggle (context menu), so it persists for newly loaded videos (Issue #178)
let videoDetectionDisabled = false;

const startObserving = () => {
    if (!mutationObserver) initMutationObserver();

    mutationObserver?.observe(document, OBSERVER_OPTIONS);
    // (re)attach to shadow roots already on the page, since disconnect() drops them too
    observeShadowRoots(document);
};

/**
 * A MutationObserver on `document` doesn't see changes inside shadow roots,
 * so every open shadow root under `node` is observed separately, gets the blur
 * stylesheet, and has the media already inside it processed.
 */
const observeShadowRoots = (node) => {
    for (const root of collectShadowRoots(node)) {
        // observing the same target again just refreshes the options, so this is safe to repeat
        mutationObserver?.observe(root, OBSERVER_OPTIONS);
        if (seenShadowRoots.has(root)) continue;
        seenShadowRoots.add(root);
        processNode(root, (node) => {
            observeNode(node, false);
        });
    }
};

const initMutationObserver = () => {
    // if (mutationObserver) mutationObserver.disconnect();
    mutationObserver = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            if (mutation.type === "childList") {
                mutation.addedNodes.forEach((node) => {
                    processNode(node, (node) => {
                        observeNode(node, false);
                    });
                    observeShadowRoots(node);
                });
            } else if (mutation.type === "attributes") {
                // if the src attribute of an image or video changes, process it
                const node = mutation.target;
                observeNode(node, mutation?.attributeName === "src");
            }
        });
    });
    startObserving();
};

const attachObserversListener = () => {
    // fired by shadow-hook.js (MAIN world) when an element already in the page gets a shadow root
    listenToEvent("hb-shadow-root-attached", (event) => {
        if (!mutationObserver) return; // detection is off
        // composedPath()[0] is the real host, even when it's nested inside another shadow root
        observeShadowRoots(event.composedPath()[0]);
    });

    listenToEvent("settingsLoaded", ({ detail: settings }) => {
        _settings = settings;
        if (!_settings.shouldDetect()) {
            mutationObserver?.disconnect();
            mutationObserver = null;
        } else {
            // if observing isn't already started, start it
            if (!mutationObserver) startObserving();
        }
    });
    listenToEvent("toggleOnOffStatus", () => {
        // console.log("HB== Observers Listener", _settings.shouldDetect());
        if (!_settings?.shouldDetect()) {
            // console.log("HB== Observers Listener", "disconnecting");
            mutationObserver?.disconnect();
            mutationObserver = null;
        } else {
            // if observing isn't already started, start it
            if (!mutationObserver) startObserving();
        }
    });

    // listen to message from background to tab
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.type === "disable-detection") {
            videoDetectionDisabled = true;
            videosInProcess
                .filter(
                    // filter videos that are playing, not disabled and in process
                    (video) =>
                        video.dataset.HBstatus === STATUSES.PROCESSING &&
                        !video.paused &&
                        video.currentTime > 0
                )
                .forEach((video) => {
                    disableVideo(video);
                });
            updateBGvideoStatus(videosInProcess);
        } else if (request.type === "enable-detection") {
            videoDetectionDisabled = false;
            videosInProcess
                .filter(
                    (video) =>
                        video.dataset.HBstatus === STATUSES.DISABLED &&
                        !video.paused &&
                        video.currentTime > 0
                )
                .forEach((video) => {
                    enableVideo(video);
                });
            updateBGvideoStatus(videosInProcess);
        }
        return true;
    });
};

const killObserver = () => {
    mutationObserver?.disconnect();
    mutationObserver = null;
};

function observeNode(node, srcAttribute) {
    const isVideo = node.tagName === "VIDEO";
    if (
        !(
            (!isVideo && (_settings ? _settings.shouldDetectImages() : true)) ||
            (isVideo && (_settings ? _settings.shouldDetectVideos() : true))
        )
    )
        return;

    let sourceChildren = //some videos have source instead of src attribute
        isVideo ? node.getElementsByTagName("source")?.length : 0;
    const effectiveSrc = isVideo
        ? node.src?.length
            ? node.src
            : ""
        : getEffectiveSrc(node);
    const conditions =
        (srcAttribute || !node.dataset.HBstatus) && // has to have a new src attribute or no HBstatus (not processed yet)
        (effectiveSrc?.length > 0 || sourceChildren > 0) && // has to have a src attribute or source children
        (isVideo
            ? true
            : !isImageTooSmall(node) || node.height === 0 || node.width === 0); // if it's an image, it has to be big enough

    if (!conditions) {
        return;
    }

    // page styles don't reach inside shadow roots, so the media's shadow root needs its own copy
    const root = node.getRootNode();
    if (root !== document && root.host) addShadowRootStyle(root);

    applyBlurryStart(node);
    node.dataset.HBstatus = STATUSES.OBSERVED;

    if (node.tagName === "IMG") {
        if (node.complete && node.naturalWidth > 0) {
            processImage(node, STATUSES);
        } else {
            // wait for the image to load before processing (lazy-loaded images).
            // addEventListener so the site's own img.onload / img.onerror aren't overwritten;
            // the status check avoids processing twice when the src changes meanwhile
            node.addEventListener(
                "load",
                () => {
                    if (
                        node.naturalWidth > 0 &&
                        node.dataset.HBstatus === STATUSES.OBSERVED
                    ) {
                        processImage(node, STATUSES);
                    }
                },
                { once: true }
            );
            node.addEventListener(
                "error",
                () => {
                    if (node.dataset.HBstatus === STATUSES.OBSERVED) {
                        node.dataset.HBstatus = STATUSES.ERROR;
                    }
                },
                { once: true }
            );
        }
    } else if (node.tagName === "VIDEO") {
        if (node.src?.length || sourceChildren > 0) {
            // if the user disabled detection for this page, apply it to newly
            // loaded videos too so it persists across playlists (Issue #178)
            if (videoDetectionDisabled) {
                disableVideo(node);
                node.classList.remove("hb-blur");
                videosInProcess.push(node);
                updateBGvideoStatus(videosInProcess);
                return;
            }
            processVideo(node, STATUSES);
            // drop videos that were removed from the page (e.g. infinite-scroll feeds),
            // so they can be garbage collected
            videosInProcess = videosInProcess.filter(
                (video) => video.isConnected && video !== node
            );
            videosInProcess.push(node);
            updateBGvideoStatus(videosInProcess);
        }
    } else {
        // remove the HBstatus if the node has no src attribute
        delete node.dataset?.HBstatus;
    }
}

export {
    attachObserversListener,
    initMutationObserver,
    STATUSES,
    killObserver,
};
