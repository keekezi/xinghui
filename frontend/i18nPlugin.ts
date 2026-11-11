
import ts from 'typescript';
import type { Plugin } from 'vite';
import { japanese } from './src/i18nDictionary';

// Localize author-written JSX with exact dictionary matches. Form values, API payloads,
// arbitrary expressions and customer-supplied strings keep their original bytes.
const displayProps = new Set(['title','label','placeholder','aria-label','alt','description','text','eyebrow','note','originalLabel']);
const presentationLookups = new Set(['labels[row.phase]', 'row.note', 'controls[k]', 'toolNames[k]', 'names[row.tool]', 'axes[axis]', 'statusNames[status]||status',
  'jobLabels[status]||status', 'reviewLabels[status]||status', 'roleNames[role||\'\']||\'成员\'']);
export function i18nPlugin(): Plugin {
  return { name: 'xinghui-interface-language', enforce: 'pre',
    transform(code, rawId) {
      const id = rawId.split('?')[0].replaceAll('\\','/');
      if (!id.includes('/src/') || !id.endsWith('.tsx') || /\/i18n[^/]*\.tsx$/.test(id)) return null;
      const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const changes: {start:number; end:number; text:string}[] = [];
      const components = new Set<number>();
      const replace = (start:number,end:number,text:string) => changes.push({start,end,text});
      function component(node: ts.Node) {
        let owner: ts.Node | undefined = node;
        while (owner) {
          if (ts.isFunctionDeclaration(owner) && owner.name && /^[A-Z]/.test(owner.name.text) && owner.body) return owner;
          owner = owner.parent;
        }
      }
      function localized(node: ts.Node, expr: string, braces = false) {
        const fn = component(node);
        if (!fn?.body) return;
        components.add(fn.body.getStart(source) + 1);
        replace(ts.isJsxText(node) ? node.pos : node.getStart(source), node.end, braces ? '{' + expr + '}' : expr);
      }
      function displayExpression(node: ts.Node) {
        if (ts.isStringLiteral(node) && japanese[node.text.trim()]) {
          localized(node, '__ui(' + JSON.stringify(node.text) + ')');
        } else if (ts.isConditionalExpression(node)) {
          displayExpression(node.whenTrue); displayExpression(node.whenFalse);
        } else if (ts.isParenthesizedExpression(node)) displayExpression(node.expression);
        else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.PlusToken,ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)) {
          displayExpression(node.left); displayExpression(node.right);
        }
      }
      function visit(node: ts.Node) {
        if (ts.isJsxText(node)) {
          const label = node.text.trim();
          if (label && Object.hasOwn(japanese, label)) localized(node, '__ui(' + JSON.stringify(node.text) + ')', true);
        } else if (ts.isJsxAttribute(node) && displayProps.has(node.name.getText(source))) {
          const value = node.initializer;
          if (value && ts.isStringLiteral(value) && japanese[value.text.trim()]) localized(value, '__ui(' + JSON.stringify(value.text) + ')', true);
          else if (value && ts.isJsxExpression(value) && value.expression) displayExpression(value.expression);
        } else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) {
          const expr = node.expression;
          const lookup = expr.getText(source).replace(/\s/g,'');
          if ((lookup === 'error' && ts.isJsxElement(node.parent) && node.parent.openingElement.tagName.getText(source) === 'Notice') || presentationLookups.has(lookup) && (lookup !== 'row.note' || id.endsWith('/UploadPanel.tsx'))) localized(expr, '__ui(' + expr.getText(source) + ')');
          else displayExpression(expr);
        } else if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.initializer) && japanese[node.initializer.text.trim()]) {
          const property = node.name.getText(source);
          if (property === 'label' || (property === 'name' && id.endsWith('/App.tsx') && ts.isObjectLiteralExpression(node.parent) && node.parent.properties.some(p => p.name?.getText(source) === 'icon')))
            localized(node.initializer, '__ui(' + JSON.stringify(node.initializer.text) + ')');
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      if (!changes.length) return null;
      for (const start of components) replace(start,start,'__watchLanguage();');
      changes.sort((a,b) => b.start - a.start);
      for (const change of changes) code = code.slice(0,change.start) + change.text + code.slice(change.end);
      const depth = id.slice(id.lastIndexOf('/src/') + 5).split('/').length - 1;
      const from = (depth ? '../'.repeat(depth) : './') + 'i18n';
      return { code: 'import {uiText as __ui,useLanguage as __watchLanguage} from '+JSON.stringify(from)+';\n'+code, map:null };
    }
  };
}
