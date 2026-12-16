'use strict';

const fs = require('node:fs');
const path = require('node:path');

function archiveDirectories(root) {
    try {
        return fs.readdirSync(root, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => path.join(root, entry.name))
            .sort()
            .reverse();
    } catch { return []; }
}

function findLatestArchiveDirectory(root, requiredFiles = []) {
    return archiveDirectories(root).find(directory => requiredFiles.every(file => {
        try { return fs.statSync(path.join(directory, file)).isFile(); }
        catch { return false; }
    })) || null;
}

function findLatestArchiveFile(root, fileNames) {
    const candidates = Array.isArray(fileNames) ? fileNames : [fileNames];
    for (const directory of archiveDirectories(root)) {
        for (const fileName of candidates) {
            const filePath = path.join(directory, fileName);
            try { if (fs.statSync(filePath).isFile()) return filePath; }
            catch {}
        }
    }
    return null;
}

module.exports = { findLatestArchiveDirectory, findLatestArchiveFile };
