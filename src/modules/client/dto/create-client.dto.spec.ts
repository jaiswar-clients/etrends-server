// server/src/modules/client/dto/create-client.dto.spec.ts
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ClientSchema } from '@/db/schema/client.schema';
import { CreateNewClientDto } from './create-client.dto';

const parse = (extra: Record<string, unknown>) =>
  plainToInstance(CreateNewClientDto, { name: 'Air Niugini', ...extra });

describe('CreateNewClientDto inactive_date', () => {
  it('accepts an ISO date and turns it into a Date', async () => {
    const dto = parse({ inactive_date: '2026-06-30T18:30:00.000Z' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.inactive_date).toBeInstanceOf(Date);
    expect((dto.inactive_date as Date).toISOString()).toBe(
      '2026-06-30T18:30:00.000Z',
    );
  });

  it('accepts null (clearing the date) and a missing value', async () => {
    expect(await validate(parse({ inactive_date: null }))).toHaveLength(0);
    expect(await validate(parse({}))).toHaveLength(0);
  });

  it('rejects text that is not a date', async () => {
    const errors = await validate(parse({ inactive_date: 'next week' }));
    expect(errors.map((e) => e.property)).toEqual(['inactive_date']);
  });
});

describe('Client schema', () => {
  it('stores inactive_date as a Date that is empty by default', () => {
    const path = ClientSchema.path('inactive_date') as any;
    expect(path.instance).toBe('Date');
    expect(path.defaultValue).toBeNull();
  });
});
