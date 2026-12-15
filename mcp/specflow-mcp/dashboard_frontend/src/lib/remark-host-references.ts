interface MarkdownNode { type: string; value?: string; children?: MarkdownNode[] }
const hostMarker = /^(?:<!-- specflow:references:v1 snapshot=[a-f0-9]{64} -->|<!-- \/specflow:references -->)$/;
/** Drop Host metadata nodes without changing the source positions of reviewable prose. */
export function remarkHideHostReferences() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children) return;
      node.children = node.children.filter(child => child.type !== 'html' || !hostMarker.test(child.value?.trim() ?? ''));
      node.children.forEach(visit);
    };
    visit(tree);
  };
}
