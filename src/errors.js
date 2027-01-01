export class DatasetError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DatasetError';
    this.status = details.status ?? null;
    this.url = details.url ?? null;
    this.method = details.method ?? null;
    this.body = details.body ?? null;
    this.fields = details.fields ?? null;
    this.form = details.form ?? null;
    this.operations = details.operations ?? null;
  }
}

export class BatchError extends DatasetError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'BatchError';
    this.results = details.results ?? [];
  }
}

export class RefreshError extends DatasetError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'RefreshError';
    this.saved = true;
    this.retry = details.retry ?? null;
  }
}
