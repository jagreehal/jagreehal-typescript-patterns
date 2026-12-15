import { compile } from 'ondine-player/compiler';

// Compiles each ```mermaid fence to Ondine's SVG at build time, so pages ship the player and no Mermaid.
// compile() throws on a diagram it can't draw, which fails the build and names the page.
export default function remarkOndine() {
  const walk = (node) => {
    node.children?.forEach((child, i) => {
      if (child.type === 'code' && child.lang === 'mermaid') {
        node.children[i] = { type: 'html', value: `<ondine-player>${compile(child.value).html}</ondine-player>` };
      } else walk(child);
    });
  };
  return walk;
}
