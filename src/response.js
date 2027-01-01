/**
 * Builds the Markdown payload returned to the MCP client. Section order and
 * semantics follow Playwright MCP so models already know how to read it:
 *
 *   ### Result
 *   ### Ran Playwright code
 *   ### Open tabs
 *   ### New console messages
 *   ### Downloads
 *   ### Modal state
 *   ### Page state (URL / Title / YAML snapshot)
 */
export class Response {
  constructor(session, toolName, toolArgs) {
    this.session = session;
    this.toolName = toolName;
    this.toolArgs = toolArgs;
    this.toolResult = [];
    this.toolCode = [];
    this.toolImages = [];
    this.includeSnapshot = 'none';
    this.includeTabs = false;
    this.tabSnapshot = undefined;
    this.isErrorFlag = false;
  }

  addResult(result) {
    this.toolResult.push(result);
  }

  addError(error) {
    this.toolResult.push(String(error));
    this.isErrorFlag = true;
  }

  addCode(code) {
    this.toolCode.push(code);
  }

  addImage(image) {
    this.toolImages.push(image);
  }

  setIncludeSnapshot(full) {
    this.includeSnapshot = full ?? 'incremental';
  }

  setIncludeTabs() {
    this.includeTabs = true;
  }

  async finish() {
    const session = this.session;
    if (this.includeSnapshot !== 'none' && session.currentTab && !session.currentTab.closed) {
      try {
        this.tabSnapshot = await session.currentTab.captureSnapshot();
      } catch (error) {
        this.addError(`Failed to capture page snapshot: ${error?.message || error}`);
      }
    }

    const tabs = session.tabs;
    const showTabs = this.includeTabs || (this.includeSnapshot !== 'none' && tabs.length > 1);
    if (showTabs) {
      for (const tab of tabs) {
        if (tab.closed) continue;
        if (tab === session.currentTab && this.tabSnapshot) {
          tab.lastTitle = this.tabSnapshot.title;
          continue;
        }
        await tab.updateTitle();
      }
    }
  }

  serialize() {
    const sections = [];
    if (this.toolResult.length) {
      sections.push('### Result');
      sections.push(this.toolResult.join('\n'));
      sections.push('');
    }
    if (this.toolCode.length) {
      sections.push(`### Ran Playwright code
\`\`\`js
${this.toolCode.join('\n')}
\`\`\``);
      sections.push('');
    }
    if (this.includeSnapshot !== 'none' || this.includeTabs) {
      sections.push(...renderTabsMarkdown(this.session.tabs, this.includeTabs, this.session.currentTab));
    }
    if (this.tabSnapshot?.modalStates?.length) {
      sections.push(...renderModalStates(this.tabSnapshot.modalStates));
      sections.push('');
    } else if (this.tabSnapshot) {
      sections.push(renderTabSnapshot(this.tabSnapshot, this.includeSnapshot));
      sections.push('');
    }
    const content = [{ type: 'text', text: sections.join('\n') }];
    if (this.session.config.imageResponses !== 'omit') {
      for (const image of this.toolImages) {
        content.push({
          type: 'image',
          data: image.data.toString('base64'),
          mimeType: image.contentType,
        });
      }
    }
    return { content, isError: this.isErrorFlag };
  }
}

export function renderTabSnapshot(snapshot, includeSnapshot) {
  const lines = [];
  if (snapshot.consoleMessages?.length) {
    lines.push('### New console messages');
    for (const message of snapshot.consoleMessages) {
      lines.push(`- ${trim(message.toString(), 200)}`);
    }
    lines.push('');
  }
  if (snapshot.downloads?.length) {
    lines.push('### Downloads');
    for (const entry of snapshot.downloads) {
      if (entry.finished) {
        if (entry.error) lines.push(`- Failed to download ${entry.filename}: ${entry.error}`);
        else lines.push(`- Downloaded file ${entry.filename} to ${entry.outputFile}`);
      } else {
        lines.push(`- Downloading file ${entry.filename} ...`);
      }
    }
    lines.push('');
  }
  if (includeSnapshot === 'incremental' && snapshot.ariaSnapshotDiff === '') {
    return lines.join('\n');
  }
  lines.push('### Page state');
  lines.push(`- Page URL: ${snapshot.url}`);
  lines.push(`- Page Title: ${snapshot.title}`);
  if (includeSnapshot !== 'none') {
    lines.push('- Page Snapshot:');
    lines.push('```yaml');
    if (includeSnapshot === 'incremental' && snapshot.ariaSnapshotDiff !== undefined) {
      lines.push(snapshot.ariaSnapshotDiff);
    } else {
      lines.push(snapshot.ariaSnapshot);
    }
    lines.push('```');
  }
  return lines.join('\n');
}

export function renderTabsMarkdown(tabs, force = false, currentTab = undefined) {
  if (tabs.length === 1 && !force) return [];
  if (!tabs.length) {
    return [
      '### Open tabs',
      'No open tabs. Use the "browser_navigate" tool to navigate to a page first.',
      '',
    ];
  }
  const lines = ['### Open tabs'];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    const current = tab === currentTab ? ' (current)' : '';
    lines.push(`- ${i}:${current} [${tab.lastTitle}] (${tab.page.currentUrl()})`);
  }
  lines.push('');
  return lines;
}

export function renderModalStates(modalStates) {
  const result = ['### Modal state'];
  if (!modalStates.length) {
    result.push('- There is no modal state present');
    return result;
  }
  for (const state of modalStates) {
    result.push(`- [${state.description}]: can be handled by the "${state.clearedBy}" tool`);
  }
  return result;
}

function trim(text, maxLength) {
  const s = String(text);
  return s.length <= maxLength ? s : s.slice(0, maxLength) + '...';
}
