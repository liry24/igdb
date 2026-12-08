import { defineConfig } from 'taze'

export default defineConfig({
    mode: 'major',
    force: true,
    write: true,
    install: false,
    interactive: true,
    recursive: true,
    includeLocked: true,
    ignorePaths: ['**/node_modules/**'],
    ignoreOtherWorkspaces: true,
    depFields: {
        peerDependencies: false,
        overrides: false,
    },
})
