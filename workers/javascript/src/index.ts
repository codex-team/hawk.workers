import { MappedPosition, SourceMapConsumer } from 'source-map-js';
import { DatabaseController } from '../../../lib/db/controller';
import { EventWorker } from '../../../lib/event-worker';
import { DatabaseReadWriteError } from '../../../lib/workerErrors';
import * as WorkerNames from '../../../lib/workerNames';
import { GroupWorkerTask } from '../../grouper/types/group-worker-task';
import { MAX_BACKTRACE_FRAMES } from '../../grouper/src/data-filter';
import { SourceMapsRecord } from '../../release/types';
import * as pkg from '../package.json';
import { JavaScriptEventWorkerTask } from '../types/javascript-event-worker-task';
import { BeautifyBacktracePayload } from '../types/beautify-backtrace-payload';
import HawkCatcher from '@hawk.so/nodejs';
import { BacktraceFrame, CatcherMessagePayload, CatcherMessageType, ErrorsCatcherType, SourceCodeLine, SourceMapDataExtended } from '@hawk.so/types';
import { beautifyUserAgent, getFunctionContext } from './utils';
import { Collection } from 'mongodb';
/* eslint-disable-next-line no-unused-vars */
import { memoize } from '../../../lib/memoize';

/**
 * eslint does not count decorators as a variable usage
 */
/* eslint-disable-next-line no-unused-vars */
const MEMOIZATION_TTL = Number(process.env.MEMOIZATION_TTL ?? 0);

/**
 * Total size in bytes of source map files whose parsed consumers are kept in memory. A parsed map takes 6-8 times its file size
 */
/* eslint-disable-next-line no-unused-vars */
const SOURCE_MAP_CACHE_BYTES = 64_000_000;

/**
 * Parsed source map with the size of its file, null if the file is empty or invalid
 */
type CachedSourceMap = { consumer: SourceMapConsumer; size: number } | null;

/**
 * Materialize a string before it is placed in the backtrace cache.
 *
 * Strings returned by String.prototype.slice may retain their much larger
 * source string in V8. Source maps often contain full source files, so keeping
 * a small source-code window must not keep the complete file alive as well.
 */
function copyString(value: string): string {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Worker for handling Javascript events
 */
export default class JavascriptEventWorker extends EventWorker {
  /**
   * Worker type (will pull tasks from Registry queue with the same name)
   */
  public readonly type: ErrorsCatcherType = pkg.workerType as ErrorsCatcherType;

  /**
   * Releases collection in database
   */
  public releasesDbCollection: Collection;

  /**
   * Database Controller
   */
  private db: DatabaseController = new DatabaseController(process.env.MONGO_EVENTS_DATABASE_URI);

  /**
   * Collection where source maps stored
   */
  private releasesDbCollectionName = 'releases';

  /**
   * Start consuming messages
   */
  public async start(): Promise<void> {
    await this.db.connect();
    this.db.createGridFsBucket(this.releasesDbCollectionName);
    this.prepareCache();
    this.releasesDbCollection = this.db.getConnection().collection(this.releasesDbCollectionName);
    await super.start();
  }

  /**
   * Finish everything
   */
  public async finish(): Promise<void> {
    await super.finish();
    this.clearCache();
    await this.db.close();
  }

  /**
   * Message handle function
   *
   * @param event - event to handle
   */
  public async handle(event: JavaScriptEventWorkerTask): Promise<void> {
    if (event.payload.release && event.payload.backtrace) {
      try {
        event.payload.backtrace = await this.beautifyBacktrace({
          projectId: event.projectId,
          release: event.payload.release.toString(),
          backtrace: event.payload.backtrace.slice(0, MAX_BACKTRACE_FRAMES),
        });
      } catch (err) {
        this.logger.error('Error while beautifing backtrace', err);
      }
    }

    if (event.payload.addons?.userAgent) {
      event.payload.addons.beautifiedUserAgent = beautifyUserAgent(event.payload.addons.userAgent.toString());
    }

    await this.addTask(WorkerNames.GROUPER, {
      projectId: event.projectId,
      catcherType: this.type as CatcherMessageType,
      payload: event.payload as CatcherMessagePayload<CatcherMessageType>,
      timestamp: event.timestamp,
    } as GroupWorkerTask<ErrorsCatcherType>);
  }

  /**
   * This method tries to find a source map for passed release
   * and overrides a backtrace with parsed source-map
   *
   * @param {JavaScriptEventWorkerTask} event — js error minified
   * @returns {BacktraceFrame[]} - parsed backtrace
   */
  @memoize({ max: 200, ttl: MEMOIZATION_TTL, strategy: 'hash' })
  private async beautifyBacktrace({ projectId, release, backtrace }: BeautifyBacktracePayload): Promise<BacktraceFrame[]> {
    const releaseRecord: SourceMapsRecord = await this.getReleaseRecord(projectId, release);

    if (!releaseRecord?.files?.length) {
      return backtrace;
    }

    const result: BacktraceFrame[] = [];

    /**
     * Frames are consumed one by one, so frames from the same bundle reuse the cached source map
     */
    for (const [index, frame] of backtrace.entries()) {
      const consumedFrame = await this.consumeBacktraceFrame(frame, releaseRecord)
        .catch((error) => {
          this.logger.error('Error while consuming ' + error.stack);

          /**
           * Send error to Hawk
           */
          HawkCatcher.send(error, {
            payload: backtrace as unknown as Record<string, never>,
            releaseRecord: JSON.stringify(releaseRecord),
            backtrace: JSON.stringify(backtrace),
            projectId,
          });

          return backtrace[index];
        });

      result.push(consumedFrame);
    }

    /**
     * Copy strings so the cached result does not retain whole source files that lines were derived from
     */
    return JSON.parse(JSON.stringify(result));
  }

  /**
   * Try to parse backtrace item with source map
   *
   * @param {BacktraceFrame} stackFrame — one line of stack
   * @param {SourceMapsRecord} releaseRecord — what we store in DB (map file name, origin file name, maps files)
   */
  private async consumeBacktraceFrame(stackFrame: BacktraceFrame,
    releaseRecord: SourceMapsRecord): Promise<BacktraceFrame> {
    /**
     * Sometimes catcher can't extract file from the backtrace
     */
    if (!stackFrame.file) {
      return stackFrame;
    }

    /**
     * One releaseRecord can contain several source maps for different chunks,
     * so find a map for current stack-frame file
     */
    const mapForFrame: SourceMapDataExtended = releaseRecord.files.find((mapFileName: SourceMapDataExtended) => {
      /**
       * File name with full path from stack frame
       * For example, 'file:///main.js' or 'file:///codex.so/static/js/main.js'
       */
      const fullPathFileName = stackFrame.file;

      /**
       * Origin file name from source map
       * For example, 'main.js' or 'static/js/main.js'
       */
      const originFileName = mapFileName.originFileName;

      return fullPathFileName.includes(originFileName);
    });

    if (!mapForFrame) {
      return stackFrame;
    }

    const consumer = (await this.getSourceMapConsumer(mapForFrame._id))?.consumer;

    if (!consumer) {
      return stackFrame;
    }

    /**
     * Error's original position
     */
    const originalLocation: MappedPosition = consumer.originalPositionFor({
      line: stackFrame.line,
      column: stackFrame.column,
      /**
       * Helps to get exact position if column is not accurate enough
       */
      bias: SourceMapConsumer.LEAST_UPPER_BOUND,
    });

    /**
     * source-map-js returns nulls when the generated position is not in the map.
     * Assigning them would wipe the catcher coordinates and set sourceCode to [].
     *
     * Fixes bug: https://github.com/codex-team/hawk.workers/issues/600
     */
    if (!originalLocation.source) {
      return stackFrame;
    }

    /**
     * Source code lines
     */
    let lines = [];

    let functionContext = originalLocation.name;

    /**
     * Get source code lines above and below event line
     * If source file path is missing then skip source lines reading
     *
     * Fixes bug: https://github.com/codex-team/hawk.workers/issues/121
     */
    if (originalLocation.source) {
      try {
        /**
         * Get 5 lines above and 5 below
         */
        lines = this.readSourceLines(consumer, originalLocation);

        const originalContent = consumer.sourceContentFor(originalLocation.source);

        functionContext = await getFunctionContext(
          originalContent,
          originalLocation.line,
          originalLocation.source
        ) ?? originalLocation.name;
      } catch (e) {
        HawkCatcher.send(e, { stackFrame: JSON.stringify(stackFrame) });
        this.logger.error('Can\'t get function context');
        this.logger.error(e);
      }
    }

    return Object.assign(stackFrame, {
      line: originalLocation.line,
      column: originalLocation.column,
      file: originalLocation.source,
      function: typeof functionContext === 'string' ? copyString(functionContext) : functionContext,
      sourceCode: lines,
    }) as BacktraceFrame;
  }

  /**
   * Downloads and parses source map file. GridFS files never change, so the result is cached by file id
   *
   * @param mapId - id of the map file in the bucket
   */
  @memoize({ max: SOURCE_MAP_CACHE_BYTES, length: (cached: CachedSourceMap) => cached?.size || 1, ttl: MEMOIZATION_TTL, strategy: 'concat' })
  private async getSourceMapConsumer(mapId: SourceMapDataExtended['_id']): Promise<CachedSourceMap> {
    const mapContent = await this.loadSourceMapFile(mapId);

    if (!mapContent?.length) {
      return null;
    }

    const consumer = this.consumeSourceMap(mapContent.toString());

    return consumer ? { consumer, size: mapContent.length } : null;
  }

  /**
   * Downloads source map file from Grid FS
   *
   * @param mapId - id of the map file in the bucket
   */
  private loadSourceMapFile(mapId: SourceMapDataExtended['_id']): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];

      const readstream = this.db.getBucket().openDownloadStream(mapId)
        .on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        })
        .on('error', (error) => {
          reject(error);
        })
        .on('end', () => {
          readstream.destroy();
          resolve(Buffer.concat(chunks));
        });
    });
  }

  /**
   * Reads near-placed lines from the original source
   *
   * @param {SourceMapConsumer} consumer - consumer for course maps
   * @param {MappedPosition} original - source file's line,column,source etc
   * @returns {SourceCodeLine[]}
   */
  private readSourceLines(
    consumer: SourceMapConsumer,
    original: MappedPosition
  ): SourceCodeLine[] {
    const sourceContent = consumer.sourceContentFor(original.source, true);

    if (!sourceContent) {
      return null;
    }

    const margin = 5;
    const firstLine = Math.max(original.line - margin, 1);
    const lastLine = original.line + margin;
    const newline = /\r\n|\r|\n/g;
    const focusedLines: SourceCodeLine[] = [];
    let lineNumber = 1;
    let lineStart = 0;

    /**
     * Do not split the entire source file when only an eleven-line window is
     * needed. In addition to the allocation cost, split's sliced strings can
     * retain the full source in the memoized beautified backtrace.
     */
    while (lineNumber <= lastLine) {
      const match = newline.exec(sourceContent);
      const lineEnd = match ? match.index : sourceContent.length;

      if (lineNumber >= firstLine) {
        focusedLines.push({
          line: lineNumber,
          content: copyString(sourceContent.slice(lineStart, lineEnd)),
        } as SourceCodeLine);
      }

      if (!match) {
        break;
      }

      lineStart = match.index + match[0].length;
      lineNumber++;
    }

    return focusedLines;
  }

  /**
   * Return source map for passed release from DB
   * Source Map are delivered at the building-time from client's server to the Source Maps Worker
   *
   * @param {string} projectId - event's project id
   * @param {string} release - bundle version passed with source map and same release passed to the catcher's init
   */
  private async getReleaseRecord(projectId: string, release: string): Promise<SourceMapsRecord> {
    try {
      const releaseRecord = await this.releasesDbCollection
        .findOne({
          projectId,
          release,
        }, {
          sort: {
            _id: -1,
          },
        });

      return releaseRecord;
    } catch (err) {
      this.logger.error('Error while getting release record', err);
      throw new DatabaseReadWriteError(err);
    }
  }

  /**
   * Promise style decorator around source-map consuming method.
   * Source Map Consumer is an object allowed to extract original position by line and col
   *
   * @param {string} mapBody - source map content
   */
  private consumeSourceMap(mapBody: string): SourceMapConsumer {
    try {
      const rawSourceMap = JSON.parse(mapBody);

      return new SourceMapConsumer(rawSourceMap);
    } catch (e) {
      this.logger.error(`Error on source-map consumer initialization: ${e}`);
    }
  }
}
