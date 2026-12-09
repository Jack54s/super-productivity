/** Shared HTTP error type and list pagination for the headless REST API. */

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PaginationParams {
  offset: number;
  limit: number | undefined;
}

export interface PaginationMeta {
  offset: number;
  /** null means the response was not limited. */
  limit: number | null;
  total: number;
  returned: number;
  hasMore: boolean;
}

export interface Page<T> {
  items: T[];
  pagination: PaginationMeta;
}

const parseNonNegativeInt = (raw: string, key: string, min: number): number => {
  if (!/^\d+$/.test(raw) || Number(raw) < min) {
    throw new RequestError(
      400,
      'VALIDATION_ERROR',
      `${key} must be an integer >= ${min}`,
    );
  }
  return Number(raw);
};

/** `offset` starts at 0; `limit` is optional and applies after filtering. */
export const parsePagination = (searchParams: URLSearchParams): PaginationParams => {
  const rawOffset = searchParams.get('offset');
  const rawLimit = searchParams.get('limit');
  return {
    offset: rawOffset === null ? 0 : parseNonNegativeInt(rawOffset, 'offset', 0),
    limit: rawLimit === null ? undefined : parseNonNegativeInt(rawLimit, 'limit', 1),
  };
};

export const paginate = <T>(items: readonly T[], params: PaginationParams): Page<T> => {
  // Filtering after hydration already produced the full result; slicing here
  // keeps it stable and lets callers request the next page deterministically.
  const sliced = params.limit
    ? items.slice(params.offset, params.offset + params.limit)
    : items.slice(params.offset);
  return {
    items: sliced,
    pagination: {
      offset: params.offset,
      limit: params.limit ?? null,
      total: items.length,
      returned: sliced.length,
      hasMore: params.offset + sliced.length < items.length,
    },
  };
};
