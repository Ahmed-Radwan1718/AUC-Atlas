const {
  deleteCloudinaryMaterial
} = require("./cloudinaryCourseMaterials");
const {
  deleteImageKitMaterial,
  deletePendingImageKitMaterial
} = require("./imageKitCourseMaterials");

async function deleteStoredCourseMaterial(material: any) {
  const data = material || {};

  const { invalidateMaterialMetadata } = require("../../materialFiles");
  invalidateMaterialMetadata(data);
  try {
    if (data.storageProvider === "imagekit") {
      return await deleteImageKitMaterial(
        data.imagekitFileId || data.fileId,
        data.storageKey
      );
    }
    // Legacy Cloudinary materials remain accessible and removable.
    return await deleteCloudinaryMaterial(data.storageKey);
  } finally { invalidateMaterialMetadata(data); }
}

async function deletePendingCourseMaterial(authorization: any) {
  const data = authorization || {};

  if (data.storageProvider === "imagekit") {
    return deletePendingImageKitMaterial(data.storageKey);
  }

  return deleteCloudinaryMaterial(data.storageKey);
}

export {
  deleteStoredCourseMaterial,
  deletePendingCourseMaterial
};
