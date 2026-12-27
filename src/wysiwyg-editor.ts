import { Editor, defaultValueCtx, editorViewCtx, rootCtx } from '@milkdown/core';
import { history, historyProviderConfig } from '@milkdown/plugin-history';
import { closeHistory } from '@milkdown/prose/history';
import { listener, listenerCtx } from '@milkdown/plugin-listener';
import { NodeSelection, Plugin } from '@milkdown/prose/state';
import { isInTable } from '@milkdown/prose/tables';
import {
  commonmark,
  insertHrCommand,
  imageSchema,
  setLinkCommand,
  toggleBlockquoteCommand,
  toggleBulletListCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleOrderedListCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInHeadingCommand,
} from '@milkdown/preset-commonmark';
import {
  deleteSelectedCellsCommand,
  getGfmFormat,
  gfm,
  insertTableCommand,
  selectTableCommand,
  taskCheckboxPlugin,
  toggleStrikethroughCommand,
  toggleTaskListCommand,
} from '@milkdown/preset-gfm';
import { $prose, $view, callCommand, getMarkdown, insert } from '@milkdown/utils';
import { resourceId } from './joplin-items';

type ResourceHandlers = {
  resolveImage: (src: string) => Promise<string>;
  openLink: (href: string) => boolean;
  onError: (error: Error) => void;
};

const wordHistory = $prose(() => new Plugin({
  appendTransaction(transactions, _oldState, state) {
    if (transactions.some(transaction =>
      ['paste', 'cut', 'drop'].includes(transaction.getMeta('uiEvent')),
    )) {
      return closeHistory(state.tr);
    }
    return null;
  },
  props: {
    handleDOMEvents: {
      paste(view) { view.dispatch(closeHistory(view.state.tr)); return false; },
      cut(view) { view.dispatch(closeHistory(view.state.tr)); return false; },
      drop(view) { view.dispatch(closeHistory(view.state.tr)); return false; },
    },
    handleTextInput(view, _from, _to, text) {
      if (!view.composing && /^\s$/.test(text)) {
        view.dispatch(closeHistory(view.state.tr));
      }
      return false;
    },
  },
}));

export type WysiwygToolbarCommand =
  | 'paragraph'
  | 'bold'
  | 'italic'
  | 'strikethrough'
  | 'inline-code'
  | 'link'
  | 'bullet-list'
  | 'ordered-list'
  | 'task-list'
  | 'heading-1'
  | 'heading-2'
  | 'heading-3'
  | 'blockquote'
  | 'horizontal-rule'
  | 'table'
  | 'delete-table'
  | 'delete-divider';
export type WysiwygFormat = ReturnType<typeof getGfmFormat> & { inTable: boolean };

export class WysiwygMarkdownEditor {
  private editor: Editor | null = null;
  private root: HTMLElement | null = null;
  private resources: ResourceHandlers | null = null;

  async mount(
    root: HTMLElement,
    markdown: string,
    onChange: (markdown: string) => void,
    onFormatChange: (format: WysiwygFormat) => void,
    resources: ResourceHandlers,
  ): Promise<void> {
    this.resources = resources;
    this.root = root;
    root.addEventListener('click', this.handleLinkClick);

    const editor = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, markdown);
        ctx.set(historyProviderConfig.key, { depth: 200, newGroupDelay: 300 });
        ctx.get(listenerCtx).markdownUpdated((_ctx, current, previous) => {
          if (current !== previous) onChange(current);
        });
        ctx.get(listenerCtx).stateUpdated((ctx, state) => {
          onFormatChange({ ...getGfmFormat(ctx, state), inTable: isInTable(state) });
        });
      })
      .use(commonmark)
      .use(gfm)
      .use(taskCheckboxPlugin)
      .use(history)
      .use(wordHistory)
      .use($view(imageSchema.node, () => node => {
        const image = document.createElement('img');
        image.alt = String(node.attrs.alt ?? '');
        image.title = String(node.attrs.title ?? '');
        const src = String(node.attrs.src ?? '');
        let destroyed = false;
        if (resourceId(src)) {
          image.addEventListener('error', () => {
            if (!destroyed && image.src) resources.onError(new Error(`Could not display image attachment "${image.alt || src}".`));
          });
          void resources.resolveImage(src).then(url => {
            if (!destroyed) image.src = url;
          }).catch(error => {
            if (!destroyed) {
              image.className = 'resource-image-error';
              resources.onError(error instanceof Error ? error : new Error('Could not load image attachment.'));
            }
          });
        } else {
          image.src = src;
        }
        return { dom: image, ignoreMutation: () => true, destroy() { destroyed = true; } };
      }))
      .use(listener);

    this.editor = editor;
    await editor.create();
  }

  getMarkdown(): string {
    return this.getEditor().action(getMarkdown());
  }

  insertMarkdown(markdown: string): void {
    const editor = this.getEditor();
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(closeHistory(view.state.tr));
    });
    editor.action(insert(markdown));
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(closeHistory(view.state.tr));
    });
  }

  runCommand(command: Exclude<WysiwygToolbarCommand, 'link' | 'delete-table' | 'delete-divider'>): void {
    const editor = this.getEditor();
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(closeHistory(view.state.tr));
      view.focus();
    });

    switch (command) {
      case 'paragraph':
        editor.action(callCommand(turnIntoTextCommand.key));
        break;
      case 'bold':
        editor.action(callCommand(toggleStrongCommand.key));
        break;
      case 'italic':
        editor.action(callCommand(toggleEmphasisCommand.key));
        break;
      case 'strikethrough':
        editor.action(callCommand(toggleStrikethroughCommand.key));
        break;
      case 'inline-code':
        editor.action(callCommand(toggleInlineCodeCommand.key));
        break;
      case 'bullet-list':
        editor.action(callCommand(toggleBulletListCommand.key));
        break;
      case 'ordered-list':
        editor.action(callCommand(toggleOrderedListCommand.key));
        break;
      case 'task-list':
        editor.action(callCommand(toggleTaskListCommand.key));
        break;
      case 'heading-1':
        editor.action(callCommand(wrapInHeadingCommand.key, 1));
        break;
      case 'heading-2':
        editor.action(callCommand(wrapInHeadingCommand.key, 2));
        break;
      case 'heading-3':
        editor.action(callCommand(wrapInHeadingCommand.key, 3));
        break;
      case 'blockquote':
        editor.action(callCommand(toggleBlockquoteCommand.key));
        break;
      case 'horizontal-rule':
        editor.action(callCommand(insertHrCommand.key));
        break;
      case 'table':
        editor.action(callCommand(insertTableCommand.key));
        break;
    }
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(closeHistory(view.state.tr));
    });
  }

  setLink(href: string): boolean {
    const editor = this.getEditor();
    editor.action((ctx) => ctx.get(editorViewCtx).focus());
    return editor.action(callCommand(setLinkCommand.key, { href }));
  }

  deleteCurrentTable(): boolean {
    const editor = this.getEditor();
    const inTable = editor.action((ctx) => isInTable(ctx.get(editorViewCtx).state));
    if (!inTable) return false;

    editor.action(callCommand(selectTableCommand.key));
    return editor.action(callCommand(deleteSelectedCellsCommand.key));
  }

  deleteCurrentDivider(): boolean {
    return this.getEditor().action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const selection = view.state.selection;
      if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'hr') {
        return false;
      }

      view.dispatch(view.state.tr.deleteSelection());
      return true;
    });
  }

  async destroy(): Promise<void> {
    const editor = this.editor;
    this.editor = null;
    this.root?.removeEventListener('click', this.handleLinkClick);
    this.root = null;
    this.resources = null;

    if (editor) {
      await editor.destroy();
    }
  }

  private getEditor(): Editor {
    if (!this.editor) {
      throw new Error('The WYSIWYG editor has not been mounted');
    }
    return this.editor;
  }

  private handleLinkClick = (event: MouseEvent): void => {
    if (!(event.target instanceof Element)) return;

    const link = event.target.closest<HTMLAnchorElement>('.ProseMirror a[href]');
    if (!link || !this.root?.contains(link)) return;

    const href = link.getAttribute('href') ?? '';
    if (this.resources?.openLink(href)) {
      event.preventDefault();
      return;
    }
    const url = new URL(link.href);
    if (!['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) return;

    event.preventDefault();
    window.open(url.href, '_blank', 'noopener,noreferrer');
  };
}
