'use strict';

const fs = require('node:fs');
const path = require('node:path');

function findLatestArchiveDirectory(root, requiredFiles = []) {
    let folders;
    try {
        folders = fs.readdirSync(root, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name)
            .sort()
            .reverse();
    } catch { return null; }

    for (const folder of folders) {
        const directory = path.join(root, folder);
        if (requiredFiles.every(file => {
            try { return fs.statSync(path.join(directory, file)).isFile(); }
            catch { return false; }
        })) return directory;
    }
    return null;
}

function findLatestArchiveFile(root, fileName) {
    const directory = findLatestArchiveDirectory(root, [fileName]);
    return directory ? path.join(directory, fileName) : null;
}

module.exports = { findLatestArchiveDirectory, findLatestArchiveFile };
