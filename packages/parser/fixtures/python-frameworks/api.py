from fastapi import APIRouter, Depends

router = APIRouter()


def get_service():
    return {}


@router.get("/items")
async def items(service=Depends(get_service)):
    return service.keys()
