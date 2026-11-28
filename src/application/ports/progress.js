// Whether whoever watches the engine's work has asked it to stop. The page's progress strip installs itself here when
// the page starts; in a worker, in Node or under the hooks nothing is installed, nothing asks, and a read that should
// stop is given an AbortSignal instead.

let stopAsked = () => false;

/**
 * @param {{ stopAsked: () => boolean }} port
 */
export function progressInstall(port) {
  stopAsked = port.stopAsked;
}

/** True once the person watching asked the work to stop; the engine checks it at a row group boundary. */
export function progressStopAsked() {
  return stopAsked();
}
