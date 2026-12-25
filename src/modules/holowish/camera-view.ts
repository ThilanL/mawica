/**
 * HoloWish camera view gate (HW9). Pure and dependency-free. The camera view (iPhone, and phones without WebXR AR) needs the browser's camera,
 * which Mawica's Permissions-Policy turns off on every page. Runtime switch, off unless MAWICA_HOLOWISH_CAMERA_VIEW is exactly "on". When on,
 * src/proxy.ts allows the camera, for our own origin only, on ONE kind of document: a HoloWish card page the visitor may open. Every other
 * page, every other card and the API keep camera=(). The browser still asks the recipient, and only after they tap "Open camera view".
 */
type Env = Record<string, string | undefined>;

export function holoCameraViewOn(env: Env = process.env): boolean {
  return env.MAWICA_HOLOWISH_CAMERA_VIEW === "on";
}

/** The site's policy (next.config.ts) with only the camera changed; tests keep the two equal otherwise. */
export const HOLO_CARD_PERMISSIONS_POLICY = "camera=(self), microphone=(), geolocation=(), payment=(), xr-spatial-tracking=(self)";
