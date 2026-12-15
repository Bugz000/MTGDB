'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');
const { isIP } = require('node:net');

function isLoopback(address) {
    const value = String(address || '').toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');
    return value === '::1' || value === 'localhost' || (isIP(value) === 4 && value.startsWith('127.'));
}

function digest(value) {
    return createHash('sha256').update(value).digest();
}

/** Protect destructive operations; remote access requires an explicit bearer token. */
function createAdminGuard(token) {
    const expected = token ? digest(token) : null;
    return function adminGuard(req, res, next) {
        const deny = (status) => res.status(status).json({ success: false, error: 'Admin access denied.' });
        if (expected) {
            const match = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
            if (!match || !timingSafeEqual(expected, digest(match[1]))) return deny(401);
            return next();
        }

        const host = req.headers.host || '';
        const hostMatch = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host);
        if (!isLoopback(req.socket.remoteAddress) || !hostMatch || !isLoopback(hostMatch[1])) return deny(403);
        if (req.headers.origin) {
            try {
                const origin = new URL(req.headers.origin).origin;
                const expectedOrigin = new URL((req.socket.encrypted ? 'https://' : 'http://') + host).origin;
                if (origin !== expectedOrigin) return deny(403);
            } catch { return deny(403); }
        }
        return next();
    };
}

module.exports = { createAdminGuard };
