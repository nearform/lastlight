import type { Ref } from "react";
import {
  MDXEditor,
  type MDXEditorMethods,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  markdownShortcutPlugin,
  linkPlugin,
  toolbarPlugin,
  UndoRedo,
  BoldItalicUnderlineToggles,
  BlockTypeSelect,
  ListsToggle,
  CreateLink,
} from "@mdxeditor/editor";
import "@mdxeditor/editor/style.css";

interface ArtifactMarkdownEditorProps {
  ref?: Ref<MDXEditorMethods>;
  markdown: string;
  onChange: (markdown: string) => void;
  className?: string;
  /**
   * Called when the document holds markup the editor will not load (raw HTML).
   * The editor is then empty, so the caller should show the document another
   * way rather than let someone edit and save the blank.
   */
  onUnsupported: () => void;
}

/**
 * The MDXEditor mount for build-asset docs. These docs are agent-written, so
 * raw HTML in them is never parsed into editor nodes: with HTML processing on,
 * MDXEditor turns tags into nodes that copy every attribute (event handlers
 * included) onto the live DOM. `suppressHtmlProcessing` leaves HTML unparsed,
 * the import fails, and `onUnsupported` fires instead.
 */
export function ArtifactMarkdownEditor({ ref, markdown, onChange, className, onUnsupported }: ArtifactMarkdownEditorProps) {
  return (
    <MDXEditor
      ref={ref}
      markdown={markdown}
      onChange={(md) => onChange(md)}
      onError={() => onUnsupported()}
      suppressHtmlProcessing
      className={className}
      contentEditableClassName="ll-prose ll-prose-editor"
      plugins={[
        headingsPlugin(),
        listsPlugin(),
        quotePlugin(),
        thematicBreakPlugin(),
        linkPlugin(),
        markdownShortcutPlugin(),
        toolbarPlugin({
          toolbarContents: () => (
            <>
              <UndoRedo />
              <BoldItalicUnderlineToggles />
              <BlockTypeSelect />
              <ListsToggle />
              <CreateLink />
            </>
          ),
        }),
      ]}
    />
  );
}
