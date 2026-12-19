// Exercise the real launcher and inherited descriptors without opening Zoom.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
if (require.main !== module) {
    const fork = childProcess.fork;
    childProcess.fork = (file, args, options) => {
        if (!file.endsWith('/worker/main.js')) throw Error('Unexpected fork');
        return fork(__filename, args, options);
    };
} else {
    let directory;
    process.on('message', message => {
        if (message.type === 'start') {
            directory = message.sessionDir;
            process.send({ type: 'status', status: 'recording' });
        }
        if (message.type === 'stop') {
            process.send({ type: 'done', files: [] });
            process.exitCode = 0;
            process.disconnect();
        }
    });
    process.on('disconnect', () => {
        if (process.exitCode === 0 || !directory) return;
        const timer = setInterval(() => {
            if (fs.existsSync(join(directory, 'release'))) {
                clearInterval(timer);
                fs.writeFileSync(join(directory, 'finished'), '');
            }
        }, 25);
        setTimeout(() => process.exit(1), 15000).unref();
    });
}
