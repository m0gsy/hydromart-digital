import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { FileScanPort } from '../../application/ports/file-scan.port';
import { HrConfigService } from '../../config/hr-config.service';
import { clamdFinds } from './clamd';

/**
 * Files are scanned by the `clamav` container (docker-compose.prod.yml). Without CLAMD_HOST there is no
 * scanner and nothing is scanned: that is a laptop and the test stack. Production sets it in the compose
 * file itself, and scripts/check-hardening.mjs fails when it does not.
 */
@Injectable()
export class ClamdFileScanAdapter implements FileScanPort {
  private readonly logger = new Logger(ClamdFileScanAdapter.name);

  constructor(private readonly config: HrConfigService) {}

  async assertClean(body: Buffer, uploadedBy: string): Promise<void> {
    const { host, port } = this.config.clamd;
    if (!host) return;
    let found: string | null;
    try {
      found = await clamdFinds(host, port, body);
    } catch (error) {
      this.logger.error(`An upload by ${uploadedBy} was refused because it could not be scanned: ${(error as Error).message}`);
      throw new ServiceUnavailableException('Pemindai file sedang tidak tersedia. Coba lagi sebentar lagi.');
    }
    if (found) {
      this.logger.warn(`An upload by ${uploadedBy} was refused: clamd found ${found}`);
      if (found.startsWith('Heuristics.Encrypted')) {
        throw new BadRequestException('File ini, atau lampiran di dalamnya, memakai kata sandi sehingga tidak bisa diperiksa. Hapus kata sandinya, lalu unggah lagi.');
      }
      if (found.startsWith('Heuristics.Limits')) {
        throw new BadRequestException('Isi file ini terlalu rumit untuk diperiksa. Simpan ulang sebagai PDF biasa, lalu unggah lagi.');
      }
      throw new BadRequestException('File ditolak karena terdeteksi mengandung program berbahaya. Periksa komputer atau ponsel asalnya.');
    }
  }
}
