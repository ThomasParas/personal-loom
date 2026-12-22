from fastapi import APIRouter, Request, Response

from ..auth import COOKIE_NAME, SESSION_TTL
from ..schemas import Login

router = APIRouter(prefix="/api/auth")


@router.post("/login")
def login(body: Login, request: Request, response: Response) -> dict[str, bool]:
    client = request.client.host if request.client else "unknown"
    session = request.app.state.auth.login(body.password, client)
    response.set_cookie(
        COOKIE_NAME,
        session,
        max_age=SESSION_TTL,
        httponly=True,
        samesite="lax",
        secure=request.url.scheme == "https",
    )
    return {"authenticated": True}


@router.post("/logout")
def logout(response: Response) -> dict[str, bool]:
    response.delete_cookie(COOKIE_NAME)
    return {"authenticated": False}


@router.get("/status")
def status(request: Request) -> dict[str, bool]:
    return {"authenticated": request.app.state.auth.is_owner(request)}
