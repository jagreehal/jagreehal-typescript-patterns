// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightThemeNova from 'starlight-theme-nova';
import tailwindcss from '@tailwindcss/vite';
import remarkOndine from './src/remark-ondine.mjs';

// Use base path for GitHub Pages deployment
// For local development, you can override with: BASE=/ pnpm dev
const base = process.env.BASE || '/jagreehal-typescript-patterns';

// https://astro.build/config
export default defineConfig({
  site: 'https://jagreehal.github.io',
  base,
  // The ESLint chapter became the Oxlint chapter; keep the old URL working
  redirects: {
    '/patterns/eslint': `${base.replace(/\/$/, '')}/patterns/lint`,
  },
  markdown: {
    remarkPlugins: [remarkOndine],
  },
  integrations: [
    starlight({
      title: 'TypeScript Patterns',
      description: 'Production-ready patterns for testable, type-safe TypeScript applications',
      plugins: [starlightThemeNova()],
      tableOfContents: false,
      components: {
        // Adds a "copy page as Markdown" button beside every chapter title
        PageTitle: './src/components/PageTitle.astro',
      },
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/jagreehal/jagreehal-typescript-patterns' },
      ],
      head: [
        // autovisualizer: draws <auto-visualizer> statecharts. Pinned to the release these pages were checked with.
        {
          tag: 'script',
          attrs: { type: 'module', src: 'https://cdn.jsdelivr.net/npm/autovisualizer@0.10.0/public/embed/embed.js' },
        },
        // ondine-player: steps through the Mermaid diagrams remark-ondine compiled. Pinned like autovisualizer.
        {
          tag: 'script',
          attrs: { src: 'https://cdn.jsdelivr.net/npm/ondine-player@0.1.1/dist/ondine-player.element.js' },
        },
        // Give the players Starlight's light/dark choice, and follow the theme toggle.
        {
          tag: 'script',
          content: `const syncOndine = () => { const dark = document.documentElement.dataset.theme === 'dark'; document.querySelectorAll('ondine-player').forEach((p) => dark ? p.setAttribute('theme', 'dark') : p.removeAttribute('theme')); };
document.addEventListener('DOMContentLoaded', syncOndine);
new MutationObserver(syncOndine).observe(document.documentElement, { attributeFilter: ['data-theme'] });`,
        },
      ],
      sidebar: [
        { label: 'Use with Your AI Assistant', slug: 'use-with-ai' },
        {
          label: 'Core Patterns',
          items: [
            { label: 'Testing & Testability', slug: 'patterns/testing' },
            { label: 'Testing Levels', slug: 'patterns/testing-levels' },
            { label: 'Browser Journeys', slug: 'patterns/browser-journeys' },
            { label: 'Test Data and Fakes', slug: 'patterns/test-data' },
            { label: 'Testing External Infrastructure', slug: 'patterns/testing-external-services' },
            { label: 'Simulating Third-Party Services', slug: 'patterns/third-party-doubles' },
            { label: 'Testing Failure Scenarios', slug: 'patterns/testing-failure-scenarios' },
            { label: 'Test Quality', slug: 'patterns/test-quality' },
            { label: 'Property-Based Testing', slug: 'patterns/property-based-testing' },
            { label: 'CI Gates and Triage', slug: 'patterns/ci-gates' },
            { label: 'Functions Over Classes', slug: 'patterns/functions' },
            { label: 'Validation at the Boundary', slug: 'patterns/validation' },
            { label: 'Typed Errors', slug: 'patterns/errors' },
            { label: 'Composing Workflows', slug: 'patterns/workflows' },
            { label: 'Composition Patterns', slug: 'patterns/composition' },
            { label: 'Observability with OpenTelemetry', slug: 'patterns/opentelemetry' },
            { label: 'Point-in-Time Capture', slug: 'patterns/point-in-time-capture' },
            { label: 'Resilience Patterns', slug: 'patterns/resilience' },
            { label: 'API Design Patterns', slug: 'patterns/api' },
          ],
        },
        {
          label: 'Enforcement',
          items: [
            { label: 'Configuration at Startup', slug: 'patterns/configuration' },
            { label: 'Feature Flags', slug: 'patterns/feature-flags' },
            { label: 'TypeScript Config', slug: 'patterns/typescript-config' },
            { label: 'Lint Rules', slug: 'patterns/lint' },
            { label: 'Complexity Limits', slug: 'patterns/complexity' },
            { label: 'Monorepo Patterns', slug: 'patterns/monorepos' },
          ],
        },
        {
          label: 'Verification',
          items: [
            { label: 'Performance Testing', slug: 'patterns/performance' },
            { label: 'Conclusion', slug: 'patterns/conclusion' },
          ],
        },
        {
          label: 'Bonus',
          items: [
            { label: 'AI Coding Agents', slug: 'patterns/ai-agents' },
            { label: 'React Architecture', autogenerate: { directory: 'patterns/react' } },
          ],
        },
      ],
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
