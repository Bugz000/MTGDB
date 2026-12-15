'use strict';

const { createWorkerTask } = require('./worker-task');

function createFtsRebuilder(options) {
    const task = createWorkerTask({ ...options, label: 'FTS rebuild' });
    return { rebuild: task.run, cancel: task.cancel, close: task.close };
}

module.exports = { createFtsRebuilder };
