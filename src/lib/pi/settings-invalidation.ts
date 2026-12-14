// These revisions describe saved local settings, not live Pi authentication.
let resourceRevision = 0;
let scopeRevision = 0;
let savedScope: string[] | undefined;

function localSettingsResourceRevision(): number {
  return resourceRevision;
}

function invalidateLocalSettingsResources(): void {
  resourceRevision += 1;
}

function localModelScopeRevision(): number {
  return scopeRevision;
}

function savedLocalModelScope(): string[] | undefined {
  return savedScope ? [...savedScope] : undefined;
}

function confirmLocalModelScope(scope: string[]): void {
  savedScope = [...scope];
  scopeRevision += 1;
}

export {
  localSettingsResourceRevision,
  invalidateLocalSettingsResources,
  localModelScopeRevision,
  savedLocalModelScope,
  confirmLocalModelScope,
};
