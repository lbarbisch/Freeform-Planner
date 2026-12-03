/** WebHID for the SpaceMouse: 3Dconnexion devices are granted without the browser's device
 * chooser, so the SpaceMouse works as soon as the app starts. Other permissions are denied. */
import type { Session } from 'electron';

export const SPACEMOUSE_VENDORS = [0x256f /* 3Dconnexion */, 0x046d /* Logitech, older models */];

const ALLOWED_PERMISSIONS = new Set(['hid', 'clipboard-sanitized-write', 'fullscreen']);

export function setupPermissions(session: Session): void {
  session.on('select-hid-device', (event, details, callback) => {
    event.preventDefault();
    const device = details.deviceList.find((d) => SPACEMOUSE_VENDORS.includes(d.vendorId));
    callback(device?.deviceId);
  });
  session.setDevicePermissionHandler((details) => details.deviceType === 'hid' && SPACEMOUSE_VENDORS.includes(Number((details.device as { vendorId?: number }).vendorId)));
  session.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
  session.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
}
