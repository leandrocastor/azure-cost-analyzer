import { mkdtemp, open, readFile, unlink, writeFile, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import InvestigateCommand from '@/cli/commands/investigate';
import { INVESTIGATION_DEMO } from '../../src/demo/cost-investigation';
import { CostInvestigationService } from '@/services/cost-investigation';

describe('investigate command', () => {
  let directory: string;
  const created: string[] = [];

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cost-investigation-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const file of created.splice(0)) await unlink(file);
    await rmdir(directory);
  });
  const target = (name: string): string => {
    const file = path.join(directory, name);
    created.push(file);
    return file;
  };

  it('runs the demonstration without Azure configuration and prints machine-readable JSON', async () => {
    const output = vi
      .spyOn(InvestigateCommand.prototype, 'log')
      .mockImplementation(() => undefined);
    await InvestigateCommand.run(['--demo', '--format', 'json']);
    const text = output.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(JSON.parse(text)).toMatchObject({
      synthetic: true,
      baseline: '2026-08',
      current: '2026-09',
      currencies: [
        expect.objectContaining({ currency: 'BRL', delta: '830.00' }),
        expect.anything(),
      ],
    });
  });

  it('reads local FOCUS files and creates a private HTML report', async () => {
    const input = target('input.csv');
    const output = target('report.html');
    await writeFile(input, INVESTIGATION_DEMO.csv);
    await InvestigateCommand.run([
      '--input',
      input,
      '--baseline',
      '2026-08',
      '--current',
      '2026-09',
      '--output',
      output,
    ]);
    expect(await readFile(output, 'utf8')).toContain('BRL 830.00');
    expect(await readFile(output, 'utf8')).not.toContain('DEMONSTRAÇÃO');
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  });

  it('does not overwrite an existing report or input', async () => {
    const input = target('input.csv');
    const output = target('existing.json');
    await writeFile(input, INVESTIGATION_DEMO.csv);
    await writeFile(output, 'preserve');
    await expect(
      InvestigateCommand.run(['--demo', '--format', 'json', '--output', output]),
    ).rejects.toThrow('EEXIST');
    await expect(
      InvestigateCommand.run([
        '--input',
        input,
        '--baseline',
        '2026-08',
        '--current',
        '2026-09',
        '--output',
        input,
      ]),
    ).rejects.toThrow('must not overwrite');
    expect(await readFile(output, 'utf8')).toBe('preserve');
    expect(await readFile(input, 'utf8')).toBe(INVESTIGATION_DEMO.csv);
  });

  it('rejects directories and invalid UTF-8 before creating a report', async () => {
    const invalid = target('invalid.csv');
    await writeFile(invalid, Buffer.from([0xff, 0xfe, 0xfd]));
    const args = ['--baseline', '2026-08', '--current', '2026-09', '--format', 'json'];
    await expect(InvestigateCommand.run(['--input', directory, ...args])).rejects.toThrow(
      'expected a regular CSV',
    );
    await expect(InvestigateCommand.run(['--input', invalid, ...args])).rejects.toThrow(
      'encoded data',
    );
  });

  it.each(['\r\n', '""', 'á'])(
    'preserves records and provenance when a stream chunk splits %j',
    async (boundary) => {
      const input = target('chunked.csv');
      const prefix =
        '\uFEFFBillingPeriodStart,BillingPeriodEnd,BillingCurrency,BilledCost,ServiceName,ChargeCategory,Extra\r\n' +
        '2026-08-01,2026-09-01,BRL,1,Compute,Usage,';
      const suffix = '\r\n2026-09-01,2026-10-01,BRL,2,"Compute ""á""\r\nservice",Usage,value\r\n';
      const offset = suffix.indexOf(boundary);
      const padding = 65535 - Buffer.byteLength(prefix + suffix.slice(0, offset));
      const content = prefix + 'x'.repeat(padding) + suffix;
      await writeFile(input, content);

      const service = new CostInvestigationService();
      const streamed = await service.analyzeFiles([input], '2026-08', '2026-09');
      expect(streamed).toEqual(
        service.analyze([{ name: 'chunked.csv', content }], '2026-08', '2026-09'),
      );
      expect(streamed.evidence[1]).toMatchObject({
        serviceName: 'Compute "á"\nservice',
        startLine: 3,
        endLine: 4,
      });
      expect(streamed.currencies[0]).toMatchObject({ baselineCost: '1.00', currentCost: '2.00' });
    },
  );

  it('rejects duplicate streamed inputs and malformed UTF-8 at the end of a file', async () => {
    const input = target('input.csv');
    const invalid = target('truncated.csv');
    await writeFile(input, INVESTIGATION_DEMO.csv);
    await writeFile(
      invalid,
      Buffer.concat([Buffer.from(INVESTIGATION_DEMO.csv), Buffer.from([0xc3])]),
    );
    const service = new CostInvestigationService();
    await expect(service.analyzeFiles([input, input], '2026-08', '2026-09')).rejects.toThrow(
      'Duplicate input file',
    );
    await expect(service.analyzeFiles([invalid], '2026-08', '2026-09')).rejects.toThrow(
      'encoded data',
    );
  });

  it('streams more than 50 MiB without including other billing periods', async () => {
    const input = target('large.csv');
    const file = await open(input, 'wx');
    try {
      await file.writeFile(
        'BillingPeriodStart,BillingPeriodEnd,BillingCurrency,BilledCost,ServiceName,ChargeCategory,Extra\n',
      );
      const excluded =
        '2026-07-01,2026-08-01,BRL,3,Compute,Usage,' + 'x'.repeat(1024 * 1024) + '\n';
      for (let i = 0; i < 51; i += 1) await file.writeFile(excluded);
      await file.writeFile(
        '2026-08-01,2026-09-01,BRL,1,Compute,Usage,x\n' +
          '2026-09-01,2026-10-01,BRL,2,Compute,Usage,x\n',
      );
    } finally {
      await file.close();
    }

    expect((await stat(input)).size).toBeGreaterThan(50 * 1024 * 1024);
    const result = await new CostInvestigationService().analyzeFiles([input], '2026-08', '2026-09');
    expect(result.sources[0]).toMatchObject({ rowCount: 53, selectedRowCount: 2 });
    expect(result.currencies[0]).toMatchObject({ baselineCost: '1.00', currentCost: '2.00' });
    expect(result.warnings.join(' ')).toContain('51 linha(s) fora');
  }, 60_000);

  it.each([
    [[], 'Provide --input'],
    [['--input', 'unused.csv'], 'requires --baseline'],
    [['--demo', '--baseline', '2026-08'], 'fixed synthetic periods'],
    [['--demo', '--input', 'unused.csv'], 'cannot also be provided'],
  ] satisfies [string[], string][])(
    'rejects ambiguous or incomplete input %j',
    async (args, message) => {
      await expect(InvestigateCommand.run(args)).rejects.toThrow(message);
    },
  );
});
