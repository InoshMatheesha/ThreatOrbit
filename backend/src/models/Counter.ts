import { model, Schema } from 'mongoose';

/** A named running number that never goes back, even after batches are deleted. */
export interface CounterDoc {
  _id: string;
  count: number;
}

const counterSchema = new Schema<CounterDoc>(
  { _id: { type: String, required: true }, count: { type: Number, default: 0 } },
  { versionKey: false },
);

export const Counter = model<CounterDoc>('Counter', counterSchema);
