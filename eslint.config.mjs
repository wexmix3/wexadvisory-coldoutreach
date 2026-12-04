import { defineConfig, globalIgnores } from 'eslint/config'
import nextVitals from 'eslint-config-next/core-web-vitals'
import nextTs from 'eslint-config-next/typescript'

// Flat config (Next 16 removed `next lint`). Same rule sets as the old
// .eslintrc.json: next/core-web-vitals + next/typescript.
export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // New React Compiler rules shipped with eslint-plugin-react-hooks 7 (via eslint-config-next 16).
    // They flag the existing `useEffect(() => { load() }, ...)` data-loading pattern in the
    // send/sent/templates pages, which works at runtime. Warn instead of error so the upgrade
    // does not change app code; refactor those pages separately if wanted.
    rules: {
      'react-hooks/immutability': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
    },
  },
  globalIgnores(['.next/**', 'out/**', 'build/**', 'next-env.d.ts', 'node_modules/**']),
])
