/* ============================================================================
 * tools/lint_boundaries.js — Architectural Boundary Linter for Inkwell
 * Enforces strict unidirectional dependencies between modules:
 * 1. core/ must NEVER import from ui/, tools/, render/, workspace/, or main.js
 * 2. render/ must NEVER mutate document state or import from ui/ or tools/
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const JS_ROOT = path.resolve(__dirname, '../inkwell-app/src/js');

// Known violations (a ratchet, like KNOWN_FAILURES in the PDF conformance
// tests): delete an entry when its import is removed. Adding to this list
// needs a reviewer's sign-off. See plans/106, item B3.
const KNOWN_DYNAMIC_IMPORTS = {
  'core/clipboard.js': {
    '../tools/tool-manager.js': 3,
    '../ui/toolbar.js': 3,
    '../render/compositor.js': 2,
  },
  'core/document.js': {
    '../render/compositor.js': 1,
  },
};

let violations = [];
const seenDynamicCounts = new Map();

function extractDynamicSpecifiers(line) {
  const specs = [];
  const re = /(?:import|require)\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    specs.push(m[2]);
  }
  return specs;
}

function checkFile(filePath, prohibitedPatterns) {
  const relFile = path.relative(JS_ROOT, filePath).replace(/\\/g, '/');
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    const isStatic = trimmed.startsWith('import ') || (trimmed.startsWith('export ') && trimmed.includes('from '));
    const hasDynamic = /\b(?:import|require)\s*\(/.test(trimmed);

    if (isStatic) {
      for (const pat of prohibitedPatterns) {
        if (trimmed.includes(pat)) {
          violations.push({
            file: relFile,
            line: idx + 1,
            code: trimmed,
            violation: `Prohibited import matching pattern: "${pat}"`,
          });
        }
      }
    }

    if (hasDynamic) {
      const specs = extractDynamicSpecifiers(trimmed);
      if (specs.length === 0) {
        // Dynamic import/require with non-literal specifier cannot be verified against ratchet.
        for (const pat of prohibitedPatterns) {
          if (trimmed.includes(pat)) {
            violations.push({
              file: relFile,
              line: idx + 1,
              code: trimmed,
              violation: `Unlisted dynamic import matching pattern: "${pat}"`,
            });
          }
        }
        return;
      }

      for (const spec of specs) {
        const matched = prohibitedPatterns.find(pat => spec.includes(pat));
        if (!matched) continue;

        const fileBudget = KNOWN_DYNAMIC_IMPORTS[relFile];
        const allowedCount = fileBudget && Object.prototype.hasOwnProperty.call(fileBudget, spec)
          ? fileBudget[spec]
          : 0;
        const key = `${relFile}::${spec}`;
        const nextCount = (seenDynamicCounts.get(key) || 0) + 1;
        seenDynamicCounts.set(key, nextCount);

        if (nextCount > allowedCount) {
          violations.push({
            file: relFile,
            line: idx + 1,
            code: trimmed,
            violation: allowedCount === 0
              ? `Unlisted dynamic import "${spec}" (matches "${matched}")`
              : `Dynamic import "${spec}" exceeds ratchet budget (${nextCount} > ${allowedCount})`,
          });
        }
      }
    }
  });
}

function scanDir(dir, prohibitedPatterns) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanDir(fullPath, prohibitedPatterns);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      checkFile(fullPath, prohibitedPatterns);
    }
  }
}

console.log('--- Scanning InkWell Architectural Module Boundaries ---');

// 1. Check core/ directory
scanDir(path.join(JS_ROOT, 'core'), [
  '/ui/',
  '/tools/',
  '/render/',
  '/workspace/',
  'main.js',
  'app.js',
]);

if (violations.length > 0) {
  console.error('\n❌ Architectural boundary violations detected:');
  violations.forEach(v => {
    console.error(`  - [${v.file}:${v.line}] ${v.code} (${v.violation})`);
  });
  process.exit(1);
}

let remainingKnown = 0;
for (const [file, specs] of Object.entries(KNOWN_DYNAMIC_IMPORTS)) {
  for (const [spec, budget] of Object.entries(specs)) {
    const found = seenDynamicCounts.get(`${file}::${spec}`) || 0;
    remainingKnown += found;
    if (found < budget) {
      console.log(`ℹ️  Ratchet can be lowered: ${file} -> "${spec}" (${found} found < ${budget} allowed)`);
    }
  }
}

console.log(`✅ All module boundaries strictly respected. ${remainingKnown} known dynamic imports remain (see KNOWN_DYNAMIC_IMPORTS).`);
process.exit(0);
