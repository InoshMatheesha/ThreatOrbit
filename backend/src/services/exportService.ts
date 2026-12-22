import { Batch, type BatchDoc } from '../models/Batch.js';
import { Counter } from '../models/Counter.js';
import type { ItemView } from './resultViews.js';

/** `ThreatOrbit_0001.xlsx`. A batch gets the next number at its first Excel download and keeps it, so downloading again gives the same name. */
export async function xlsxFileName(batch: BatchDoc): Promise<string> {
  let number = batch.exportNumber;
  if (!number) {
    const counter = await Counter.findOneAndUpdate(
      { _id: 'xlsxExport' },
      { $inc: { count: 1 } },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    await Batch.updateOne(
      { _id: batch._id, exportNumber: { $exists: false } },
      { $set: { exportNumber: counter!.count } },
      { timestamps: false },
    );
    // Read it back: if two first downloads ran at once, both use the number that was stored.
    number = (await Batch.findById(batch._id, { exportNumber: 1 }).lean())?.exportNumber ?? counter!.count;
  }
  return `ThreatOrbit_${String(number).padStart(4, '0')}.xlsx`;
}

export function toJson(batch: BatchDoc, items: ItemView[]) {
  return {
    exportedAt: new Date().toISOString(),
    batch: {
      id: batch._id,
      label: batch.label ?? null,
      status: batch.status,
      createdBy: batch.createdBy,
      createdAt: batch.createdAt,
      completedAt: batch.completedAt ?? null,
      totals: batch.totals,
      counters: batch.counters,
      providers: batch.providers,
    },
    indicators: items,
  };
}
