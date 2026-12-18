const crypto = require('crypto');
const os = require('os');

// Ed25519 Public Key ONLY (safe to ship inside Electron app.asar)
// Private signing key resides exclusively in the vendor's offline key generator.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAkdxVpTWODiUEJfpz+kM+p8iOydhkvQv0ED8YkeaNe7A=
-----END PUBLIC KEY-----`;

const KEY_PREFIX = 'EPOS1-';

function getMachineId() {
    const cpus = os.cpus();
    const networkInterfaces = os.networkInterfaces();

    // Collect non-internal MAC addresses deterministically (sorted)
    const macs = [];
    for (const key of Object.keys(networkInterfaces).sort()) {
        for (const iface of networkInterfaces[key] || []) {
            if (!iface.internal && iface.mac && iface.mac !== '00:00:00:00:00:00') {
                macs.push(iface.mac.toLowerCase());
            }
        }
    }
    const mac = macs.length > 0 ? [...new Set(macs)].sort()[0] : 'UNKNOWN_MAC';

    const raw = JSON.stringify({
        cpus: cpus[0]?.model || 'UNKNOWN_CPU',
        mac,
        hostname: os.hostname(),
        platform: os.platform(),
        arch: os.arch()
    });

    const hash = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
    // Format: EPOS-XXXX-XXXX-XXXX-XXXX
    return `EPOS-${hash.substring(0, 4)}-${hash.substring(4, 8)}-${hash.substring(8, 12)}-${hash.substring(12, 16)}`;
}

function validateLicenseKey(machineId, licenseKey) {
    if (!machineId || !licenseKey || typeof licenseKey !== 'string') return false;
    const trimmed = licenseKey.trim();
    if (!trimmed.startsWith(KEY_PREFIX)) return false;

    const sigB64Url = trimmed.slice(KEY_PREFIX.length);
    if (!sigB64Url) return false;

    try {
        const signature = Buffer.from(sigB64Url, 'base64url');
        if (signature.length !== 64) return false;

        const payload = Buffer.from(String(machineId).trim().toUpperCase(), 'utf8');
        return crypto.verify(null, payload, PUBLIC_KEY_PEM, signature);
    } catch {
        return false;
    }
}

module.exports = { getMachineId, validateLicenseKey };
