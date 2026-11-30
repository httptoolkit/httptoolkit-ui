import { expect } from '../../../test-setup';

import {
    Formatters,
    EditorFormatter,
    MAX_JSON_FORMAT_SIZE,
    MAX_HEX_FORMAT_SIZE
} from '../../../../src/model/events/body-formatting';

const jsonOfSize = (size: number) => {
    const prefix = '{"data":"';
    const suffix = '"}';
    return Buffer.from(prefix + 'a'.repeat(size - prefix.length - suffix.length) + suffix);
};

describe('Body formatting', () => {

    describe('for hex', () => {
        const formatter = Formatters.raw as EditorFormatter;

        it('should render small content synchronously, in lines of 16 bytes', () => {
            const input = Buffer.from(Array.from({ length: 20 }, (_, i) => i));
            expect(formatter.render(input)).to.equal(
                '00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F\n' +
                '10 11 12 13'
            );
        });

        it('should render larger content asynchronously, in lines of 16 bytes', async () => {
            const input = Buffer.alloc(4096, 0xAB);
            const result = await formatter.render(input);
            const lines = result.split('\n');

            expect(lines.length).to.equal(256);
            expect(lines.every(l => l === Array(16).fill('AB').join(' '))).to.equal(true);
        });

        it('should truncate very large content', async function () {
            this.timeout(30000);

            const input = Buffer.alloc(MAX_HEX_FORMAT_SIZE + 100, 0x01);
            const result = await formatter.render(input);
            const lines = result.split('\n');

            expect(lines.length).to.equal(MAX_HEX_FORMAT_SIZE / 16 + 1);
            expect(lines[lines.length - 1]).to.equal('[-- Truncated to 4MB --]');
        });
    });

    (['json', 'json-records'] as const).forEach((format) => {
        describe(`for ${format}`, () => {
            const formatter = Formatters[format] as EditorFormatter;

            it('should format small content synchronously', () => {
                expect(formatter.render(Buffer.from('{"a":1}'))).to.equal('{\n  "a": 1\n}');
            });

            it('should format content up to the size limit', async function () {
                this.timeout(30000);

                const input = jsonOfSize(MAX_JSON_FORMAT_SIZE);
                const result = await formatter.render(input);

                expect(result.length).to.equal(input.byteLength + 5);
                expect(result.slice(0, 12)).to.equal('{\n  "data": ');
            });

            it('should return content over the size limit unformatted', () => {
                const input = jsonOfSize(MAX_JSON_FORMAT_SIZE + 1);
                const result = formatter.render(input);

                expect(typeof result).to.equal('string');
                expect((result as string).length).to.equal(input.byteLength);
                expect((result as string).slice(0, 9)).to.equal('{"data":"');
            });
        });
    });

});
