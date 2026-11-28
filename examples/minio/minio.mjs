// Where MinIO is, and the keys only the server holds.
export const MINIO = {
  endpoint: process.env.MINIO_URL || "http://127.0.0.1:9000",
  bucket: "lake",
  region: "us-east-1",
  accessKeyId: "minio",
  secretAccessKey: "minio-secret",
};
