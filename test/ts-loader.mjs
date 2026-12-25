import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(`
  import fs from 'node:fs/promises';
  import { stripTypeScriptTypes } from 'node:module';
  export async function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !specifier.endsWith('.ts') && !specifier.endsWith('.tsx') && !specifier.endsWith('.js')) {
      for (const ext of ['.ts', '.tsx', '.js']) {
        try { await fs.access(new URL(specifier + ext, context.parentURL)); return nextResolve(specifier + ext, context); } catch {}
      }
    }
    return nextResolve(specifier, context);
  }
  export async function load(url, context, nextLoad) {
    if (url.endsWith('.ts') || url.endsWith('.tsx')) {
      const source = await fs.readFile(new URL(url), 'utf8');
      return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform' }), shortCircuit: true };
    }
    return nextLoad(url, context);
  }
`), import.meta.url);
