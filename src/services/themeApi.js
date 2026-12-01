import path from 'path';
import { randomBytes } from 'crypto';
import mime from 'mime-types';
import { normalizeRemoveOptions } from '../core/concurrent-progress.js';

const MAX_ASSET_PAGES = 500;

/**
 * Unwrap a response returned with `{ returnResponse: true }` while staying
 * compatible with tests/mocks that return the parsed body directly.
 * @param {*} response
 * @returns {{ body: *, headers: Record<string, *> }}
 */
function unwrapHttpResponse(response) {
  if (
    response &&
    typeof response === 'object' &&
    !Array.isArray(response) &&
    'body' in response &&
    'headers' in response
  ) {
    return {
      body: response.body,
      headers: response.headers || {},
    };
  }
  return { body: response, headers: {} };
}

/**
 * Read a response header case-insensitively.
 * @param {Record<string, *>} headers
 * @param {string} name
 * @returns {string|null}
 */
function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value !== undefined && value !== null) {
      return Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return null;
}

/**
 * Determine the next page number from Finqu API pagination headers.
 * Never guesses `currentPage + 1` blindly because the API wraps out-of-range
 * page numbers back to page 1.
 * @param {Record<string, *>} headers
 * @param {number} currentPage
 * @returns {number|null}
 */
function nextPageFromHeaders(headers, currentPage) {
  const totalPagesRaw = readHeader(headers, 'x-pagination-count');
  const pageRaw = readHeader(headers, 'x-pagination-page');
  const totalPages = totalPagesRaw ? Number.parseInt(totalPagesRaw, 10) : NaN;
  const headerPage = pageRaw ? Number.parseInt(pageRaw, 10) : currentPage;
  const effectivePage =
    Number.isInteger(headerPage) && headerPage > 0 ? headerPage : currentPage;

  if (Number.isInteger(totalPages) && totalPages > 0) {
    return effectivePage < totalPages ? effectivePage + 1 : null;
  }

  const linkHeader = readHeader(headers, 'link');
  if (linkHeader) {
    const match = linkHeader.match(/<([^>]+)>\s*;\s*rel=["']?next["']?/i);
    if (match) {
      try {
        const nextUrl = new URL(match[1]);
        const nextPage = Number.parseInt(
          nextUrl.searchParams.get('page') || '',
          10,
        );
        if (Number.isInteger(nextPage) && nextPage > effectivePage) {
          return nextPage;
        }
      } catch {
        // Ignore malformed Link URLs
      }
    }
  }

  return null;
}

/**
 * Append `page=<n>` to an endpoint URL, preserving existing query parameters
 * and never switching host/scheme from our configured `apiAssetPath`.
 * @param {string} endpoint
 * @param {number} page
 * @returns {string}
 */
function endpointForPage(endpoint, page) {
  if (page <= 1) return endpoint;
  const separator = endpoint.includes('?') ? '&' : '?';
  return `${endpoint}${separator}page=${page}`;
}
/**
 * Theme API service for Finqu CLI
 * Handles all theme-related API operations
 */

/**
 * ThemeAPI class for managing theme operations
 */
export class ThemeApi {
  /**
   * Create a new ThemeAPI service
   * @param {Object} httpClient HTTP client
   * @param {Object} tokenManager Token manager
   * @param {Object} logger Logger instance
   * @param {Object} config Configuration object
   */
  constructor(httpClient, tokenManager, logger, config) {
    this.httpClient = httpClient;
    this.tokenManager = tokenManager;
    this.logger = logger;
    this.config = config;
    this.apiRoot = config.get('resourceUrl');
    // Get API version from config or use default
    this.apiVersion = config.get('apiVersion', '3.2');

    if (!this.apiRoot) {
      logger.printError('API root URL not configured');
      throw new AppError(
        'API root URL not configured. Please sign in first with `finqu sign-in`',
      );
    }

    if (this.config.get('store')) {
      this.apiAssetPath = [
        this.apiRoot,
        this.apiVersion,
        'channels',
        this.config.get('store').id,
        'themes',
        this.config.get('store').themeId,
        'versions',
        this.config.get('store').versionId,
      ].join('/');
    }
  }

  /**
   * Sets the API asset path for theme operations
   * @param {string} apiAssetPath New API asset path
   */
  setApiAssetPath(apiAssetPath) {
    this.apiAssetPath = apiAssetPath;
    this.logger.printVerbose(`API asset path set to: ${apiAssetPath}`);
  }

  /**
   * Sets the API root URL
   * @param {string} apiRoot New API root URL
   */
  setApiRoot(apiRoot) {
    this.apiRoot = apiRoot;
    this.logger.printVerbose(`API root set to: ${apiRoot}`);
  }

  /**
   * Sets the API version
   * @param {string} apiVersion New API version
   */
  setApiVersion(apiVersion) {
    this.apiVersion = apiVersion;
    this.logger.printVerbose(`API version set to: ${apiVersion}`);
  }

  /**
   * Get the full API base URL including version
   * @returns {string} The full API base URL
   */
  getApiBase() {
    return `${this.apiRoot}/${this.apiVersion}`;
  }

  /**
   * Lists themes for a specific store
   * @param {string} _merchantId Merchant ID (unused; merchant is implied by API host)
   * @param {Object} store Store object
   * @returns {Promise<Array>} List of themes
   */
  async listThemes(_merchantId, store) {
    if (!store) {
      throw new Error('Store is required to list themes');
    }

    const endpoint = `${this.getApiBase()}/channels/${store.id}/themes`;
    this.logger.printVerbose(`Fetching store themes from ${endpoint}`);

    try {
      return await this.httpClient.get(endpoint);
    } catch (err) {
      this.logger.printError('Failed to list themes', err);
      throw err;
    }
  }

  /**
   * Lists available versions for a specific theme within a store
   * @param {string} _merchantId Merchant ID (unused; merchant is implied by API host)
   * @param {Object} store Store object
   * @param {string} themeId Theme ID
   * @param {Object} [paging] Paging of the list
   * @param {number} [paging.page] Page number, from 1. The API serves at most 50 items per page
   * @returns {Promise<Array>} List of theme versions
   */
  async listVersions(_merchantId, store, themeId, paging = {}) {
    const query = paging.page > 1 ? `?page=${paging.page}` : '';
    const endpoint = `${this.getApiBase()}/channels/${store.id}/themes/${themeId}/versions${query}`;
    this.logger.printVerbose(`Fetching theme versions from ${endpoint}`);

    try {
      return await this.httpClient.get(endpoint);
    } catch (err) {
      this.logger.printError('Failed to list theme versions', err);
      throw err;
    }
  }

  /**
   * Lists stores accessible by the developer
   * @param {string} [_merchantId] Merchant ID (unused; merchant is implied by API host)
   * @returns {Promise<Array>} List of stores
   */
  async listStores(_merchantId) {
    const endpoint = `${this.getApiBase()}/channels`;
    this.logger.printVerbose(`Fetching accessible stores from ${endpoint}`);

    try {
      return await this.httpClient.get(endpoint);
    } catch (err) {
      this.logger.printError('Failed to list stores', err);
      throw err;
    }
  }

  /**
   * Gets a list of assets, optionally filtered by a key/prefix
   * @param {string|null} assetKey Optional asset key or prefix
   * @returns {Promise<Array|Object>} List of assets or single asset content
   */
  async getAssets(assetKey = null) {
    if (!this.apiAssetPath) {
      throw new Error('API asset path is not set');
    }

    let endpoint = `${this.apiAssetPath}/assets`;

    if (assetKey) {
      const assetKeyParam = encodeURIComponent(`${assetKey}`);
      // API expects nested query param asset[key] (OpenAPI flat "key" is incorrect)
      endpoint += `?asset[key]=${assetKeyParam}`;
      this.logger.printVerbose(
        `Fetching asset list for key '${assetKey}' from ${endpoint}`,
      );
    } else {
      this.logger.printVerbose(`Fetching full asset list from ${endpoint}`);
    }

    try {
      const requestOpts = {
        forever: true,
        timeout: 12000,
        gzip: true,
        returnResponse: true,
      };
      const first = unwrapHttpResponse(
        await this.httpClient.get(endpoint, requestOpts),
      );

      // Single asset content or non-array response: return as-is.
      if (!Array.isArray(first.body)) {
        return first.body;
      }

      const items = [...first.body];
      const visitedPages = new Set([1]);
      let currentPage = 1;
      let nextPage = nextPageFromHeaders(first.headers, currentPage);

      while (
        nextPage !== null &&
        !visitedPages.has(nextPage) &&
        visitedPages.size < MAX_ASSET_PAGES
      ) {
        visitedPages.add(nextPage);
        const pageEndpoint = endpointForPage(endpoint, nextPage);
        this.logger.printVerbose(
          `Fetching asset list page ${nextPage} from ${pageEndpoint}`,
        );
        const pageRes = unwrapHttpResponse(
          await this.httpClient.get(pageEndpoint, requestOpts),
        );
        if (!Array.isArray(pageRes.body) || pageRes.body.length === 0) {
          break;
        }
        items.push(...pageRes.body);
        currentPage = nextPage;
        nextPage = nextPageFromHeaders(pageRes.headers, currentPage);
      }

      return items;
    } catch (err) {
      // For specific asset requests that fail, format the error message to be more user-friendly
      if (assetKey) {
        const errorMessage =
          err.error ||
          (err.status === 404
            ? `File not found: ${assetKey}`
            : 'Failed to retrieve asset');

        // Use a single error message instead of logging multiple errors
        throw {
          status: err.status || 500,
          error: errorMessage,
        };
      } else {
        throw err; // For general asset listing, just pass through the error
      }
    }
  }

  /**
   * Triggers the asset compilation process on the server
   * @returns {Promise<void>} Promise that resolves when compilation is done
   */
  async compileAssets() {
    if (!this.apiAssetPath) {
      throw new Error('API asset path not set');
    }

    // apiAssetPath already includes the API version
    const endpoint = `${this.apiAssetPath}/assets/compile`;
    this.logger.printVerbose(`Triggering asset compilation at ${endpoint}`);

    try {
      await this.httpClient.put(endpoint, {});
      this.logger.printVerbose('Compile request successful');
    } catch (err) {
      this.logger.printError('Failed to trigger asset compilation', err);
      throw err;
    }
  }

  /**
   * Removes an asset from the server
   * @param {string} assetKey Asset key
   * @param {boolean|Object} silentOrOptions Whether to ignore errors, or options
   * @param {boolean} [silentOrOptions.quiet] Suppress per-file error logging
   * @param {boolean} [silentOrOptions.silent] Ignore errors without throwing
   * @param {Function} [silentOrOptions.onStatus] Status callback for progress UI
   * @returns {Promise<void>} Promise that resolves when asset is removed
   */
  async removeAsset(assetKey, silentOrOptions = false) {
    if (!this.apiAssetPath) {
      throw new Error('API asset path not set');
    }

    const { quiet, silent, onStatus } = normalizeRemoveOptions(silentOrOptions);

    if (onStatus) {
      onStatus(`Deleting asset: ${assetKey}`);
    }

    // apiAssetPath already includes the API version
    // API expects nested query param asset[key] (OpenAPI JSON body is incorrect)
    const url = `${this.apiAssetPath}/assets?asset[key]=${encodeURIComponent(
      assetKey,
    )}`;
    if (!quiet) {
      this.logger.printVerbose(`Removing asset '${assetKey}' from ${url}`);
    }

    try {
      await this.httpClient.delete(url);
      if (!quiet) {
        this.logger.printVerbose(`Asset '${assetKey}' removal complete`);
      }
    } catch (err) {
      if (!quiet) {
        this.logger.printVerbose(`Asset '${assetKey}' removal error!`);
      }

      if (!silent) {
        if (!quiet) {
          this.logger.printError(`Failed to remove asset '${assetKey}'`);
          this.logger.printVerbose(
            `Error details: ${err.message || JSON.stringify(err)}`,
          );
        }
        throw err;
      } else if (!quiet) {
        // If silent is true, we just log the error but don't reject
        this.logger.printVerbose(
          `Silently ignoring error for '${assetKey}': ${
            err.message || JSON.stringify(err)
          }`,
        );
      }
    }
  }

  /**
   * Downloads an asset from the server
   * @param {string} assetName Asset name
   * @param {string} filePath Local file path
   * @param {Object} fileSystem File system instance
   * @param {Object} [options] Transfer options
   * @param {boolean} [options.quiet] Suppress per-file status/success logs
   * @param {Function} [options.onStatus] Status callback for progress UI
   * @returns {Promise<boolean>} True if download was successful
   */
  async downloadAsset(assetName, filePath, fileSystem, options = {}) {
    if (!this.apiAssetPath) {
      throw new Error('API asset path not set');
    }

    const quiet = !!options.quiet;
    const onStatus =
      typeof options.onStatus === 'function' ? options.onStatus : null;

    const statusMsg = `Downloading asset: ${assetName}`;
    if (onStatus) {
      onStatus(statusMsg);
    } else if (!quiet) {
      this.logger.printStatus(statusMsg);
    }
    if (!quiet) {
      this.logger.printVerbose(`Asset content will be written to ${filePath}`);
    }

    // Ensure directory exists
    const dirname = path.dirname(filePath);
    if (!(await fileSystem.exists(dirname))) {
      if (!quiet) {
        this.logger.printStatus(`Creating directory: ${dirname}`);
      }
      await fileSystem.mkdir(dirname, { recursive: true });
    }

    if (await fileSystem.exists(filePath)) {
      const stats = await fileSystem.stat(filePath);

      if (!stats.isFile()) {
        this.logger.printVerbose(
          `Asset ${assetName} is directory, skipping sync`,
        );
        return false;
      }
    }

    const requestUrl = `${
      this.apiAssetPath
    }/assets?asset[key]=${encodeURIComponent(assetName)}`;

    // Use specific headers for downloading assets (match old-cli behavior)
    const assetHeaders = {
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
      'Cache-Control': 'max-age=0',
      Connection: 'keep-alive',
    };

    // The destination is only touched after a 2xx response, and only by a
    // rename of a completed temporary file, so a failed download never
    // truncates or replaces an existing local file.
    let body;
    try {
      body = await this.httpClient.request({
        url: requestUrl,
        method: 'GET',
        json: false, // Important: Set to false to get raw data
        encoding: null, // Get binary data
        stream: true, // Enable streaming
        headers: assetHeaders, // Pass the defined headers
        gzip: true, // Enable gzip compression
        forever: true, // Keep connections alive
      });
    } catch (error) {
      if (!quiet) {
        this.logger.printError(
          `HTTP request failed for asset: ${assetName}`,
          error,
        );
      }
      throw error;
    }

    const tempPath = path.join(
      dirname,
      `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.part`,
    );

    try {
      await new Promise((resolve, reject) => {
        const file = fileSystem.createWriteStream(tempPath);

        file.on('error', (error) => {
          body.destroy();
          if (!quiet) {
            this.logger.printError(
              `Failed to create write stream for: ${filePath}`,
              error,
            );
          }
          reject(error);
        });

        body.on('error', (error) => {
          file.destroy();
          if (!quiet) {
            this.logger.printError(
              `Request stream failed for asset: ${assetName}`,
              error,
            );
          }
          reject(error);
        });

        file.on('finish', resolve);
        file.on('open', () => body.pipe(file));
      });

      await fileSystem.rename(tempPath, filePath);
    } catch (error) {
      try {
        await fileSystem.unlink(tempPath);
      } catch {
        // The temporary file may never have been created; the download error
        // is the one to report.
      }
      throw error;
    }

    if (!quiet) {
      this.logger.printSuccess(`Downloaded asset: ${assetName}`);
      this.logger.printVerbose(`Asset ${assetName} fetch complete`);
    }
    return true;
  }

  /**
   * Uploads an asset to the server
   * @param {string} assetName Asset name
   * @param {string} filePath Local file path
   * @param {Object} fileSystem File system instance
   * @param {Object} [options] Transfer options
   * @param {boolean} [options.quiet] Suppress per-file status/success logs
   * @param {Function} [options.onStatus] Status callback for progress UI
   * @param {Function} [options.onSkip] Called with `{ reason }` when the file is
   *   not uploaded and no error is thrown (`too_large`, `not_a_file` or
   *   `symlink`)
   * @param {string} [options.rootDir] Theme directory; when given, symbolic
   *   links in any directory between it and the file are refused too
   * @returns {Promise<boolean>} True if upload was successful
   */
  async uploadAsset(assetName, filePath, fileSystem, options = {}) {
    if (!this.apiAssetPath) {
      throw new Error('API asset path not set');
    }

    const quiet = !!options.quiet;
    const onStatus =
      typeof options.onStatus === 'function' ? options.onStatus : null;

    const emitStatus = (message) => {
      if (onStatus) {
        onStatus(message);
      } else if (!quiet) {
        if (message.startsWith('Uploading file:')) {
          this.logger.printStatus(message);
        } else {
          this.logger.printInfo(message);
        }
      }
    };

    emitStatus(`Uploading file: ${assetName}`);
    if (!quiet) {
      this.logger.printVerbose(`Reading file ${assetName} from ${filePath}`);
    }

    try {
      // A symbolic link, or a file under one, is never followed: its target
      // can be anywhere, including a credential file.
      const probes = [];
      if (options.rootDir) {
        let probe = options.rootDir;
        for (const segment of path
          .relative(options.rootDir, filePath)
          .split(path.sep)) {
          probe = path.join(probe, segment);
          probes.push(probe);
        }
      } else {
        probes.push(filePath);
      }
      for (const candidate of probes) {
        const linkStats = await fileSystem.lstat(candidate);
        if (linkStats.isSymbolicLink()) {
          if (!quiet) {
            this.logger.printError(
              `Refusing to upload symbolic link: ${assetName}`,
            );
          }
          options.onSkip?.({ reason: 'symlink' });
          return false;
        }
      }

      // Check if file exists and is a file
      const stats = await fileSystem.stat(filePath);
      if (!stats.isFile()) {
        if (!quiet) {
          this.logger.printVerbose(
            `Asset ${assetName} is directory, skipping sync`,
          );
        }
        options.onSkip?.({ reason: 'not_a_file' });
        return false;
      }
      // File size check (e.g., 10MB limit)
      const MAX_SIZE = 10 * 1024 * 1024; // 10MB
      if (stats.size > MAX_SIZE) {
        this.logger.printError(
          `File ${assetName} is too large to upload (${(stats.size / 1024 / 1024).toFixed(2)} MB). Skipping.`,
        );
        options.onSkip?.({ reason: 'too_large' });
        return false;
      }
    } catch (err) {
      if (!quiet) {
        this.logger.printError(`File not found: ${filePath}`, err);
      }
      throw err;
    }

    // Detect the MIME types, fallback for text-like files
    let mimeType = mime.lookup(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const textExtensions = [
      '.liquid',
      '.md',
      '.txt',
      '.json',
      '.xml',
      '.csv',
      '.js',
      '.css',
      '.scss',
      '.sass',
      '.html',
      '.htm',
      '.yml',
      '.yaml',
      '.ts',
    ];
    if (!mimeType || textExtensions.includes(ext)) {
      mimeType = 'text/plain';
      if (!quiet) {
        this.logger.printVerbose(`Falling back to text/plain for ${assetName}`);
      }
    }

    if (!quiet) {
      this.logger.printVerbose(
        `Asset ${assetName} MIME-type detected as ${mimeType}`,
      );
    }

    let body = {};
    try {
      // Handle text files and binary files differently
      if (
        mimeType.indexOf('text/') === 0 ||
        mimeType === 'inode/x-empty' ||
        mimeType.indexOf('application/json') === 0 ||
        mimeType.indexOf('application/xml') === 0
      ) {
        emitStatus(`Uploading ${assetName} as a plain text file`);

        const fileContent = await fileSystem.readFile(filePath, 'utf-8');
        // API expects nested asset object (OpenAPI flat schema is incorrect)
        body = {
          asset: {
            key: assetName,
            value: fileContent,
          },
        };
      } else {
        emitStatus(`Uploading ${assetName} as a binary file`);

        const binaryContent = await fileSystem.readFile(filePath, {
          encoding: 'base64',
        });
        body = {
          asset: {
            key: assetName,
            attachment: binaryContent,
          },
        };
      }

      if (!quiet) {
        this.logger.printVerbose(
          `Uploading asset ${assetName} to ${this.apiAssetPath}/assets`,
        );
      }
      await this.httpClient.put(`${this.apiAssetPath}/assets`, body);
      if (!quiet) {
        this.logger.printSuccess(`Uploaded asset: ${assetName}`);
        this.logger.printVerbose(`Asset ${assetName} upload complete`);
      }

      return true;
    } catch (err) {
      if (!quiet) {
        this.logger.printError(`Failed to upload asset: ${assetName}`, err);
        this.logger.printVerbose(`Asset ${assetName} upload error!`);
      }
      throw err;
    }
  }
}

/**
 * Factory function to create a ThemeAPI service
 * @param {Object} httpClient HTTP client
 * @param {Object} tokenManager Token manager
 * @param {Object} logger Logger instance
 * @param {Object} config Configuration object
 * @returns {ThemeApi} A new ThemeAPI instance
 */
export function createThemeApi(httpClient, tokenManager, logger, config) {
  return new ThemeApi(httpClient, tokenManager, logger, config);
}
