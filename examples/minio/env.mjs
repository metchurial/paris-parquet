// Where MinIO is and the keys the app's server holds: compose.yaml's, unless the environment names others.
export const MINIO = {
  endpoint: process.env.MINIO_URL || "http://127.0.0.1:9000",
  bucket: process.env.MINIO_BUCKET || "lake",
  region: "us-east-1",
  accessKeyId: process.env.MINIO_ROOT_USER || "parisdev",
  secretAccessKey: process.env.MINIO_ROOT_PASSWORD || "parisdev-secret-not-real",
};
