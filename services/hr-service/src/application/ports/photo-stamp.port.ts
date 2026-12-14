export const PHOTO_STAMP_PORT = Symbol('PhotoStampPort');

export interface PhotoStampMeta {
  /** The moment of the punch, by the server's reckoning (the offline capture time if queued). */
  takenAt: Date;
  lat: number;
  lng: number;
  /** Metres above sea level, when the phone gave one. */
  altitudeM: number | null;
  /** Compass heading the camera faced, degrees clockwise from north, when the phone gave one. */
  headingDeg: number | null;
  /** This employee's running photo number. */
  index: number;
}

/** Writes the when and where onto an attendance photo. */
export interface PhotoStampPort {
  stamp(frame: Buffer, meta: PhotoStampMeta): Promise<Buffer>;
}
