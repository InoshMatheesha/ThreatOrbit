import type { RequestHandler } from 'express';
import { z } from 'zod';
import { audit } from '../services/audit.js';
import type { EnrichmentService } from '../services/enrichmentService.js';
import { toJson, xlsxFileName } from '../services/exportService.js';
import { toXlsx, XLSX_MIME } from '../services/exportXlsx.js';
import type { Logger } from 'pino';
import { loadBatchWithViews } from './batchController.js';

const querySchema = z.object({ format: z.enum(['xlsx', 'json']).default('xlsx') });

export function exportHandler(service: EnrichmentService, logger: Logger): RequestHandler {
  return async (req, res) => {
    const { format } = querySchema.parse(req.query);
    const { batch, views } = await loadBatchWithViews(service, String(req.params.batchId));
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const name = format === 'xlsx' ? await xlsxFileName(batch) : `threatorbit-${batch._id.slice(0, 8)}-${stamp}.json`;
    await audit(logger, 'export.download', req.user!, batch._id, {
      format,
      indicators: views.length,
      terminal: Boolean(batch.completedAt),
    });

    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    if (format === 'xlsx') {
      res.type(XLSX_MIME).send(toXlsx(views));
    } else {
      res.type('application/json; charset=utf-8').send(JSON.stringify(toJson(batch, views), null, 2));
    }
  };
}
