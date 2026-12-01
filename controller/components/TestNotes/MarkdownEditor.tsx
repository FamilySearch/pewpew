import { type Editor, EditorContent } from "@tiptap/react";
import { EditorWrapper } from "./editorStyles";

export default function MarkdownEditor ({ editor }: { editor: Editor | null }) {
  if (!editor) { return null; }

  return (
    <EditorWrapper>
      <EditorContent editor={editor} />
    </EditorWrapper>
  );
}
